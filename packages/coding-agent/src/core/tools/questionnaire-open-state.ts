import type { SessionEntry } from "../session-manager.js";
import {
	parseQuestionnaireOutcome,
	parseQuestionnaireQuestions,
	type Question,
	questionnaireFormKey,
} from "./questionnaire.js";

export const QUESTIONNAIRE_OPEN_STATE = "questionnaire_open_state/v1";

export interface OpenQuestionnaire {
	readonly openedId: string;
	readonly formKey: string;
	readonly questions: readonly Question[];
	readonly completed: number;
	readonly context?: { readonly askedAt: string };
}

export interface DeferredQuestionnaires {
	readonly sessionId: string;
	readonly leafId: string | null;
	readonly forms: readonly OpenQuestionnaire[];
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

/** Without `isAnswerSaved`, only the explicit records count, not the tool results that hold the answers. */
export function projectOpenQuestionnaires(
	entries: readonly SessionEntry[],
	isAnswerSaved?: (entryId: string) => boolean,
): OpenQuestionnaire[] {
	const open = new Map<string, OpenQuestionnaire>();
	const askedAtByCall = new Map<string, string>();
	for (const [index, entry] of entries.entries()) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			for (const block of entry.message.content) {
				if (block.type === "toolCall" && block.name === "questionnaire") {
					askedAtByCall.set(block.id, entry.timestamp);
				}
			}
		}
		if (
			entry.type === "message" &&
			entry.message.role === "toolResult" &&
			entry.message.toolName === "questionnaire" &&
			!entry.message.isError &&
			isAnswerSaved?.(entry.id)
		) {
			const result = parseCommittedQuestionnaire(entry.message.details);
			if (result?.status === "submitted") open.delete(result.formKey);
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
			const askedAt =
				previous?.type === "message" &&
				previous.message.role === "toolResult" &&
				previous.message.toolName === "questionnaire"
					? askedAtByCall.get(previous.message.toolCallId)
					: undefined;
			open.delete(formKey);
			open.set(formKey, {
				formKey,
				questions: parsed.questions,
				completed,
				openedId: entry.id,
				context: { askedAt: askedAt ?? entry.timestamp },
			});
		}
	}
	return [...open.values()].reverse();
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
