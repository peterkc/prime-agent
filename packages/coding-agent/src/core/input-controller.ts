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
			readonly triggerTurn?: boolean;
			readonly behavior?: "steer" | "followUp" | "nextTurn";
	  };

export interface InputTicket {
	/** A direct prompt is started only once preparation succeeds. */
	readonly accepted: Promise<PromptDisposition>;
	readonly delivered: Promise<void>;
	readonly completed: Promise<void>;
}

/** Operations retain pi preparation and persistence; no session fields are transferred. */
export interface SessionInputPort {
	readonly busy: () => boolean;
	readonly transcript: () => readonly AgentMessage[];
	readonly run: (inputs: readonly SessionInput[], valid: () => boolean) => Promise<boolean>;
	readonly inject: (inputs: readonly SessionInput[]) => Promise<void>;
	readonly append: (input: Extract<SessionInput, { type: "custom" }>) => void;
}

/** Pi queue readers (pendingMessageCount, getSteeringMessages, getFollowUpMessages,
 * clearQueue and extension hasPendingMessages) do not see host-held input. */
export interface SessionInputController {
	bind(port: SessionInputPort): void;
	admit(input: SessionInput): InputTicket;
	drain(point: "turn_end" | "settled"): Promise<void>;
	/** Report an input consumed by an input handler, or rejected during validation. Neither is delivered. */
	notDelivered(input: SessionInput, result: { handled: true } | { error: unknown }): void;
	started(inputs: readonly SessionInput[]): void;
	/** Called after append. Delivery is durable only for a session opened from a backend-written file. */
	delivered(input: SessionInput, message: AgentMessage): void;
	suspend(reason: "user-stop" | "restart" | "abort" | "dispose"): void;
	/** Join host work outside its own pump; a command cannot join the pump awaiting that command. */
	waitForIdle(): Promise<void>;
}
