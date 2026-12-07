import type { SessionEntry } from "../session-manager.js";
import {
	parseQuestionnaireOutcome,
	parseQuestionnaireQuestions,
	type Question,
	questionnaireFormKey,
} from "./questionnaire.js";

export const QUESTIONNAIRE_OPEN_STATE = "questionnaire_open_state/v1";
const MAX_CONTEXT_MESSAGE_LENGTH = 16_384;
const MAX_LISTED_MESSAGES = 32;

interface QuestionnaireMessageContext {
	readonly message: string;
	readonly messageShortened?: true;
}

export interface OpenQuestionnaire {
	readonly openedId: string;
	readonly formKey: string;
	readonly questions: readonly Question[];
	readonly completed: number;
	readonly context?: {
		readonly askedAt: string;
		readonly messageOmitted?: true;
	} & Partial<QuestionnaireMessageContext>;
}

export interface DeferredQuestionnaires {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly forms: readonly OpenQuestionnaire[];
	readonly omittedMessageCount?: number;
}

export interface ResolveDeferredQuestionnaire {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly openedId: string;
	readonly resolution: "answered" | "dismissed";
}

type OpenState = Omit<OpenQuestionnaire, "openedId" | "context"> & { readonly status: "opened" };
type ResolvedState = Pick<OpenQuestionnaire, "openedId" | "formKey"> & {
	readonly status: "resolved";
	readonly resolution: ResolveDeferredQuestionnaire["resolution"];
};

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function projectOpenQuestionnaires(
	entries: readonly SessionEntry[],
	messageLimit = MAX_CONTEXT_MESSAGE_LENGTH,
): OpenQuestionnaire[] {
	const open = new Map<string, OpenQuestionnaire>();
	const asks = new Map<string, NonNullable<OpenQuestionnaire["context"]>>();
	let lastAssistantMessage: QuestionnaireMessageContext | undefined;
	for (const [index, entry] of entries.entries()) {
		if (entry.type === "message" && entry.message.role === "user") {
			lastAssistantMessage = undefined;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			let current: QuestionnaireMessageContext | undefined;
			for (const block of entry.message.content) {
				if (block.type === "text" && !current?.messageShortened) {
					const text = block.text.trim();
					if (!text) continue;
					const message = current ? `${current.message}\n\n${text}` : text;
					current =
						message.length <= messageLimit
							? { message }
							: {
									message: message
										.slice(0, messageLimit)
										.replace(/[\uD800-\uDBFF]$/u, "")
										.trimEnd(),
									messageShortened: true,
								};
					lastAssistantMessage = current;
				} else if (block.type === "toolCall" && block.name === "questionnaire") {
					asks.set(block.id, { askedAt: entry.timestamp, ...lastAssistantMessage });
					current = undefined;
					lastAssistantMessage = undefined;
				}
			}
		}
		if (entry.type !== "custom" || entry.customType !== QUESTIONNAIRE_OPEN_STATE) continue;
		const data = record(entry.data);
		if (typeof data?.formKey !== "string") continue;
		const { formKey } = data;
		if (data.status === "resolved" && (data.resolution === "answered" || data.resolution === "dismissed")) {
			if (open.get(formKey)?.openedId === data.openedId && typeof data.openedId === "string") open.delete(formKey);
		} else if (data.status === "opened") {
			const parsed = parseQuestionnaireQuestions(data.questions);
			const { completed } = data;
			if (
				!("questions" in parsed) ||
				typeof completed !== "number" ||
				!Number.isInteger(completed) ||
				completed < 0 ||
				completed > parsed.questions.length ||
				questionnaireFormKey(parsed.questions) !== formKey
			)
				continue;
			// The open marker is appended immediately after the committed tool result.
			const previous = entries[index - 1];
			const ask =
				previous?.type === "message" &&
				previous.message.role === "toolResult" &&
				previous.message.toolName === "questionnaire"
					? asks.get(previous.message.toolCallId)
					: undefined;
			open.delete(formKey);
			open.set(formKey, {
				formKey,
				questions: parsed.questions,
				completed,
				openedId: entry.id,
				context: ask ?? { askedAt: entry.timestamp },
			});
		}
	}
	return [...open.values()].reverse();
}

export function listOpenQuestionnaires(
	entries: readonly SessionEntry[],
): Pick<DeferredQuestionnaires, "forms" | "omittedMessageCount"> {
	let messageCount = 0;
	const forms = projectOpenQuestionnaires(entries).map((form): OpenQuestionnaire => {
		if (!form.context?.message || ++messageCount <= MAX_LISTED_MESSAGES) return form;
		return { ...form, context: { askedAt: form.context.askedAt, messageOmitted: true } };
	});
	const omittedMessageCount = messageCount - MAX_LISTED_MESSAGES;
	return { forms, ...(omittedMessageCount > 0 ? { omittedMessageCount } : {}) };
}

export function parseCommittedQuestionnaire(
	value: unknown,
): OpenState | { status: "submitted"; formKey: string } | undefined {
	const raw = record(value);
	if (
		raw?.cancelled !== false ||
		(raw.deferred !== undefined && typeof raw.deferred !== "boolean") ||
		raw.cancelReason !== undefined ||
		!Array.isArray(raw.answers)
	)
		return;
	const parsed = parseQuestionnaireQuestions(raw.questions);
	if (!("questions" in parsed)) return;
	const { questions } = parsed;
	const answers = new Map<string, unknown>();
	for (const value of raw.answers) {
		const answer = record(value);
		if (typeof answer?.id !== "string" || answers.has(answer.id)) return;
		answers.set(answer.id, answer);
	}
	const outcome = parseQuestionnaireOutcome(questions, {
		status: raw.deferred ? "deferred" : "submitted",
		answers: Object.fromEntries(answers),
	});
	const formKey = questionnaireFormKey(questions);
	if (outcome.status === "deferred") return { status: "opened", formKey, questions, completed: answers.size };
	if (outcome.status === "submitted") return { status: "submitted", formKey };
}

export function resolvedQuestionnaire(
	form: OpenQuestionnaire,
	resolution: ResolveDeferredQuestionnaire["resolution"],
): ResolvedState {
	return { status: "resolved", formKey: form.formKey, openedId: form.openedId, resolution };
}
