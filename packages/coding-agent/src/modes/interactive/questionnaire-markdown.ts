import { mkdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { getSessionsDir } from "../../config.js";
import {
	getSessionArtifactPath,
	getSessionArtifactPathForFile,
	type SessionEntry,
} from "../../core/session-manager.js";
import { canonicalStoragePath } from "../../core/session-storage-paths.js";
import { type OpenQuestionnaire, projectOpenQuestionnaires } from "../../core/tools/questionnaire-open-state.js";
import { writeFileAtomicSync } from "../../utils/atomic-file.js";
import { execFileHidden } from "../../utils/child-process.js";
import type { AgentConnection } from "../agent-connection/types.js";
import { askedAge, deferredQuestionnaireTitle, display } from "./components/deferred-questions.js";

async function fullMessage(
	form: OpenQuestionnaire,
	connection: Pick<AgentConnection, "getSessionTree">,
): Promise<string | undefined> {
	const context = form.context;
	if (!context?.messageShortened && !context?.messageOmitted) return context?.message;

	// Fetch history only for an explicit export whose message did not fit in the tray response.
	const { tree } = await connection.getSessionTree();
	const pending = [...tree];
	const entries = new Map<string, SessionEntry>();
	while (pending.length > 0) {
		const node = pending.pop()!;
		if (entries.has(node.entry.id)) continue;
		entries.set(node.entry.id, node.entry);
		if (node.entry.id === form.openedId) break;
		for (const child of node.children) pending.push(child);
	}
	const branch: SessionEntry[] = [];
	let id: string | null = form.openedId;
	while (id !== null) {
		const entry = entries.get(id);
		if (!entry) throw new Error("The form’s place in the session history is unavailable.");
		branch.push(entry);
		entries.delete(id);
		id = entry.parentId;
	}
	const message = projectOpenQuestionnaires(branch.reverse(), Infinity).find(
		({ openedId, formKey }) => openedId === form.openedId && formKey === form.formKey,
	)?.context?.message;
	if (!message) throw new Error("The full agent message is unavailable. Review the current forms again.");
	return message;
}

// Trial: export one form on user request, without closing it.
export async function openQuestionnaireMarkdown(
	form: OpenQuestionnaire,
	sessionId: string,
	connection: Pick<AgentConnection, "getSessionTree">,
	sessionFile: string | undefined,
): Promise<{ file: string; opened: boolean }> {
	if (![sessionId, form.openedId].every((id) => typeof id === "string" && /^[a-zA-Z0-9_-]+$/.test(id))) {
		throw new Error("Invalid session or form ID for Questions export.");
	}
	const artifactDir = sessionFile
		? getSessionArtifactPathForFile(resolve(sessionFile), sessionId)
		: getSessionArtifactPath(resolve(getSessionsDir()), sessionId);
	// Configured storage parents can be aliases; do not follow links into the artifact folders.
	const storageRoot = dirname(dirname(artifactDir));
	const directory = join(canonicalStoragePath(storageRoot), relative(storageRoot, artifactDir), "questions");
	const file = join(directory, `${form.openedId}.md`);
	const message = await fullMessage(form, connection);
	if (canonicalStoragePath(directory) !== directory) {
		throw new Error("Questions export directory is a symlink.");
	}
	const age = askedAge(form.context?.askedAt, Date.now());
	const lines = [`# ${deferredQuestionnaireTitle(form)}`, ""];
	if (age) lines.push(age, "");
	if (message) lines.push(display(message, true), "");
	lines.push("## Questions", "");
	for (const question of form.questions) {
		lines.push(`### ${display(question.label)}`, "", display(question.prompt), "");
		for (const option of question.options) {
			lines.push(
				`- ${display(option.label)}${option.recommended ? " (recommended)" : ""}${option.description ? ` — ${display(option.description)}` : ""}`,
			);
		}
		if (question.allowOther) lines.push("- Other answer allowed");
		lines.push("");
	}
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	writeFileAtomicSync(file, lines.join("\n"), { mode: 0o600 });

	const opener = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
	if (!opener) return { file, opened: false };
	return new Promise((resolveResult) => {
		execFileHidden(opener, [file], { encoding: "utf8", timeout: 5_000 }, (error) =>
			resolveResult({ file, opened: !error }),
		);
	});
}
