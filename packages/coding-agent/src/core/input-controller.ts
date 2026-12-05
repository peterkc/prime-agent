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
	bind(port: SessionInputPort): void;
	/** Custom nextTurn inputs wait for the next run. Other custom inputs with triggerTurn false append without a run. */
	admit(input: SessionInput): InputTicket;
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
	suspend(reason: "user-stop" | "restart" | "abort" | "dispose"): void;
}
