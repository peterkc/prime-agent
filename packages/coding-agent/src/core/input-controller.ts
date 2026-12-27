/** Host-owned input admission and scheduling. */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai/compat";
import type { PromptDisposition } from "./agent-session.ts";
import type { InputSource } from "./extensions/index.ts";
import type { CustomMessage } from "./messages.ts";

export type SessionInput =
	| {
			readonly type: "user";
			readonly text: string;
			readonly images?: ImageContent[];
			readonly source?: InputSource;
			readonly expandPromptTemplates?: boolean;
			readonly behavior: "prompt" | "steer" | "followUp";
	  }
	| {
			readonly type: "custom";
			readonly message: Pick<CustomMessage, "customType" | "content" | "display" | "details">;
			/** Effective delivery intent at the call. Pi defaults to true while streaming, false while idle. */
			readonly triggerTurn?: boolean;
			/** Delivery mode at the call. nextTurn takes precedence over triggerTurn. Pi defaults to steer while streaming. */
			readonly behavior?: "steer" | "followUp" | "nextTurn";
	  };

/** The host settles these promises, not pi. In the reference host:
 * - If an input handler consumes the input, delivered rejects and completed resolves. Validation errors reject both.
 * - Removing pending input (including on dispose) rejects both. A user-stop or restart holds existing queued input:
 *   both can stay pending forever without resume or cancellation. A nextTurn note also needs a triggering input.
 *   Restart rejects both for newly submitted triggering custom input (except nextTurn).
 * - Delivery resolves after append. Context-only notes then complete; run inputs complete when port.run returns true.
 *   A model error or abort need not reject port.run. Without an append report, delivered can stay pending forever.
 * - A rejected run or command rejects completed and any still-pending delivered promise; it cannot undo delivery.
 *   Steering injected into a run outside the host pump can stay pending on completed even after delivery.
 */
export interface InputTicket {
	/** At admission, pi prepares every user input accepted as "queued": input handlers, template expansion,
	 * and model/auth validation when idle. Pi trusts "started" without preparing the input again.
	 * A host must accept its own commands as "started" to keep pi from preparing them like model input. */
	readonly accepted: Promise<PromptDisposition>;
	readonly delivered: Promise<void>;
	readonly completed: Promise<void>;
}

/** Operations retain pi preparation and persistence; no session fields are transferred. */
export interface SessionInputPort {
	readonly busy: () => boolean;
	readonly transcript: () => readonly AgentMessage[];
	/** Batch triggering inputs first, then held nextTurn notes in admission order. Return false if valid() fails
	 * or only nextTurn notes remain: the host keeps them. True means the run finished or no inputs remain. */
	readonly run: (inputs: readonly SessionInput[], valid: () => boolean) => Promise<boolean>;
	/** Call only during drain("turn_end"), for steering input, not nextTurn or context-only notes.
	 * A steer held during run startup misses the first model request; native pi can include it in that request. */
	readonly inject: (inputs: readonly SessionInput[]) => Promise<void>;
	/** Append context without starting a run; pi defers delivery until safe if streaming. */
	readonly append: (input: Extract<SessionInput, { type: "custom" }>) => void;
}

/** Pi queue readers (pendingMessageCount, getSteeringMessages, getFollowUpMessages,
 * clearQueue and extension hasPendingMessages) do not see host-held input.
 * The host owns its queue's idle state. Session waitForIdle() and abort() wait only for pi. */
export interface SessionInputController {
	noteDirectUserAction?(): void;
	bind(port: SessionInputPort): void;
	/** Custom nextTurn inputs wait for the next run. Other custom inputs with triggerTurn false append without a run.
	 * For a live user prompt only, prepareUser returns whether pi prepared it without interception.
	 * A stopped host can await this before releasing its queue. Pi reuses the same result on delivery. */
	admit(input: SessionInput, prepareUser?: () => Promise<boolean>): InputTicket;
	/** Pi awaits turn_end drain (and any port.inject it calls) inside the agent's turn_end listener.
	 * Settled drain can run inside port.run, after ordered submission of deferred inputs, or outside port.run
	 * when compact() or navigateTree() finishes.
	 * Do not await session.abort(), session.waitForIdle() or the host's own pump in either callback. */
	drain(point: "turn_end" | "settled"): Promise<void>;
	/** Report an input consumed by an input handler, or rejected during validation. Neither is delivered. */
	notDelivered(input: SessionInput, result: { handled: true } | { error: unknown }): void;
	started(inputs: readonly SessionInput[]): void;
	/** Called after append. Delivery is durable only for a session opened from a backend-written file. */
	delivered(input: SessionInput, message: AgentMessage): void;
	/** Pi sends no resume. "abort" means pi is stopping the current run (public abort() or the start of manual
	 * compaction), not that the host must pause its queue. The host decides whether to keep scheduling input. */
	suspend(reason: "user-stop" | "restart" | "abort" | "dispose"): void;
}
