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
	readonly context?: { readonly askedAt: string; readonly why?: string };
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

export function projectOpenQuestionnaires(entries: readonly SessionEntry[]): OpenQuestionnaire[] {
	const open = new Map<string, OpenQuestionnaire>();
	const asks = new Map<string, NonNullable<OpenQuestionnaire["context"]>>();
	let lastAssistantText: string | undefined;
	for (const [index, entry] of entries.entries()) {
		if (entry.type === "message" && entry.message.role === "user") {
			lastAssistantText = undefined;
		} else if (entry.type === "message" && entry.message.role === "assistant") {
			for (const block of entry.message.content) {
				if (block.type === "text" && block.text.trim()) {
					lastAssistantText = block.text.trim().slice(0, 320);
				} else if (block.type === "toolCall" && block.name === "questionnaire") {
					asks.set(block.id, { askedAt: entry.timestamp, why: lastAssistantText });
					lastAssistantText = undefined;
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
