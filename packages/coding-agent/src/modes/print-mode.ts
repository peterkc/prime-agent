/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "../core/agent-session-runtime.js";
import { type AgentAutonomousStatus, type AutonomousLimitReason, autonomousLimitReason } from "../core/autonomous.js";
import { type CompactionOutcomeMessage, isCompactionOutcomeMessage } from "../core/messages.js";
import { flushRawStdout, writeRawStdout } from "../core/output-guard.js";
import { killTrackedDetachedChildren } from "../utils/shell.js";
import { InProcessAgentConnection } from "./agent-connection/in-process-agent-connection.js";
import type { AgentConnection } from "./agent-connection/types.js";
import { latestAutonomousGateAttempt, selectHeadlessTerminalResult } from "./headless-completion.js";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

function isNoProgressStop(message: unknown): message is CompactionOutcomeMessage {
	return (
		isCompactionOutcomeMessage(message) &&
		message.details.outcome === "skipped" &&
		message.details.stoppedForNoProgress === true
	);
}

function describeAutonomousLimit(status: AgentAutonomousStatus, reason: AutonomousLimitReason): string {
	if (reason === "maxContinuations") {
		return `maxContinuations reached (${status.continuationsUsed}/${status.limits.maxContinuations})`;
	}
	if (reason === "maxTurns") {
		return `maxTurns reached (${status.turnsUsed}/${status.limits.maxTurns})`;
	}
	if (reason === "maxTokens") {
		return `maxTokens reached (${status.tokensUsed}/${status.limits.maxTokens})`;
	}
	const elapsed = status.startedAt === undefined ? 0 : Math.max(0, Date.now() - status.startedAt);
	return `timeoutMs reached (${elapsed}/${status.limits.timeoutMs})`;
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(runtimeHost: AgentSessionRuntime, options: PrintModeOptions): Promise<number> {
	const connection = new InProcessAgentConnection(runtimeHost);
	return runPrintModeWithConnectionInternal(connection, options, () => connection.bindHeadlessExtensions());
}

export async function runPrintModeWithConnection(
	connection: AgentConnection,
	options: PrintModeOptions,
): Promise<number> {
	return runPrintModeWithConnectionInternal(connection, options);
}

async function runPrintModeWithConnectionInternal(
	connection: AgentConnection,
	options: PrintModeOptions,
	bindHeadlessExtensions?: () => Promise<void>,
): Promise<number> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	let exitCode = 0;
	let noProgressStop: CompactionOutcomeMessage | undefined;
	let missedEvents = false;
	let disposal: Promise<void> | undefined;
	let unsubscribe: (() => void) | undefined;
	let signalConnectionClosed = (_error: Error) => {};
	const connectionClosed = new Promise<Error>((resolve) => {
		signalConnectionClosed = resolve;
	});
	const signalCleanupHandlers: Array<() => void> = [];

	const disposeConnection = (): Promise<void> => {
		if (!disposal) {
			unsubscribe?.();
			disposal = connection.dispose();
		}
		return disposal;
	};

	for (const signal of [
		"SIGINT",
		"SIGTERM",
		...(process.platform === "win32" ? [] : ["SIGHUP"]),
	] as NodeJS.Signals[]) {
		const handler = () => {
			killTrackedDetachedChildren();
			void disposeConnection().finally(() => {
				const exitCode = signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
				process.exit(exitCode);
			});
		};
		process.on(signal, handler);
		signalCleanupHandlers.push(() => process.off(signal, handler));
	}

	try {
		if (mode === "json") {
			const header = await connection.getSessionHeader();
			if (header) {
				writeRawStdout(`${JSON.stringify(header)}\n`);
			}
		}

		unsubscribe = connection.subscribe((event) => {
			if (event.type === "session_event") {
				if (mode === "json") writeRawStdout(`${JSON.stringify(event.event)}\n`);
				const sessionEvent = event.event;
				if (sessionEvent.type === "message_end" && isNoProgressStop(sessionEvent.message)) {
					noProgressStop ??= sessionEvent.message;
				}
			}
			// Events can be lost in an outage, or when a resync replaces them with the current state.
			// The run can finish before the resync that follows an outage arrives.
			if (
				event.type === "session_resynced" ||
				(event.type === "connection_status" && event.status === "reconnecting")
			) {
				missedEvents = true;
			}
			if (event.type === "closed") signalConnectionClosed(new Error(event.error ?? "Daemon connection closed"));
			if (event.type === "extension_error") {
				console.error(`Extension error (${event.extensionPath}): ${event.error}`);
			}
		});
		// Compaction can shorten the transcript, so a message count cannot mark the start of this run.
		const savedStops = new Set(
			(await connection.getMessages()).filter(isNoProgressStop).map(({ timestamp }) => timestamp),
		);
		await bindHeadlessExtensions?.();

		if (initialMessage) {
			await connection.promptAndWait(initialMessage, { images: initialImages, source: "interactive" });
		}
		for (const message of messages) {
			await connection.promptAndWait(message, { source: "interactive" });
		}

		let announcedBash = false;
		const autonomousStatus = await Promise.race([
			connection.waitForHeadlessCompletion({
				waitForRlmQuiescence: true,
				oneShot: mode === "text" ? { onWaitForBash } : {},
			}),
			connectionClosed.then((error) => {
				throw error;
			}),
		]);

		function onWaitForBash(pid: number): void {
			if (announcedBash) return;
			announcedBash = true;
			console.error(`Waiting for background bash() (process ${pid}). Press Ctrl-C to end the run.`);
		}
		const finalMessages = await connection.getMessages();
		noProgressStop ??= finalMessages.filter(isNoProgressStop).find(({ timestamp }) => !savedStops.has(timestamp));
		if (noProgressStop) exitCode = 1;
		if (mode === "json" && missedEvents) {
			console.error(
				"The JSON output may be missing events: the connection to the daemon fell behind or was interrupted.",
			);
			exitCode = 1;
		}
		if (mode === "text") {
			const { primary, compactionOutcomes } = selectHeadlessTerminalResult(finalMessages);
			if (primary?.role === "assistant") {
				if (primary.stopReason === "error" || primary.stopReason === "aborted") {
					console.error(primary.errorMessage || `Request ${primary.stopReason}`);
					exitCode = 1;
				} else {
					for (const content of primary.content) {
						if (content.type === "text") {
							writeRawStdout(`${content.text}\n`);
						}
					}
				}
			} else if (primary) {
				writeRawStdout(`${primary.content}\n`);
				if (!primary.details.success || primary.details.severity === "error") exitCode = 1;
			}
			for (const outcome of compactionOutcomes) {
				console.error(outcome.content);
				if (isNoProgressStop(outcome) && !savedStops.has(outcome.timestamp)) noProgressStop = undefined;
				if (outcome.details.outcome === "failed") exitCode = 1;
			}
		}

		if (noProgressStop) console.error(noProgressStop.content);

		const autonomousLimit = autonomousLimitReason(autonomousStatus);
		if (autonomousStatus.enabled && autonomousStatus.gates.commands.length > 0 && autonomousStatus.lastGateFailure) {
			const limitText = autonomousLimit
				? `; autonomous limit reached: ${describeAutonomousLimit(autonomousStatus, autonomousLimit)}`
				: "";
			console.error(
				`Autonomous quality gate still failing after attempt ${latestAutonomousGateAttempt(autonomousStatus)}/${autonomousStatus.gates.maxRetries}: ${autonomousStatus.lastGateFailure.exitText}${limitText}`,
			);
			exitCode = 1;
		} else if (autonomousStatus.enabled && autonomousStatus.gates.commands.length === 0 && autonomousLimit) {
			console.error(
				`Autonomous run stopped before terminal evidence; ${describeAutonomousLimit(autonomousStatus, autonomousLimit)}`,
			);
			exitCode = 1;
		}

		return exitCode;
	} catch (error: unknown) {
		console.error(error instanceof Error ? error.message : String(error));
		return 1;
	} finally {
		for (const cleanup of signalCleanupHandlers) {
			cleanup();
		}
		await disposeConnection();
		await flushRawStdout();
	}
}
