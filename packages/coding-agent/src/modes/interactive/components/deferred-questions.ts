import { getKeybindings, Markdown, type SelectItem, SelectList, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import type { OpenQuestionnaire, ResolveDeferredQuestionnaire } from "../../../core/tools/questionnaire-open-state.js";
import type { AgentConnection } from "../../agent-connection/types.js";
import { getMarkdownTheme, getSelectListTheme, theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.js";
import { keyText } from "./keybinding-hints.js";
import { MenuPanel } from "./menu-panel.js";

export function display(text: string, markdown = false): string {
	return [...stripAnsi(text)]
		.filter((char) => {
			const code = char.charCodeAt(0);
			return char === "\n" || (markdown && char === "\t") || (code >= 32 && (code < 127 || code > 159));
		})
		.join("");
}

export function deferredQuestionnaireTitle(form: OpenQuestionnaire): string {
	return display(form.questions.map(({ label }) => label).join(", "))
		.replace(/\s+/g, " ")
		.trim();
}

export function askedAge(askedAt: string | undefined, now: number): string | undefined {
	if (!askedAt) return;
	const minutes = Math.floor((now - Date.parse(askedAt)) / 60_000);
	if (!Number.isFinite(minutes)) return;
	if (minutes < 1) return "asked just now";
	if (minutes < 60) return `asked ${minutes} min ago`;
	if (minutes < 1440) return `asked ${Math.floor(minutes / 60)} hr ago`;
	const days = Math.floor(minutes / 1440);
	return `asked ${days} ${days === 1 ? "day" : "days"} ago`;
}

export class DeferredQuestionsPanel extends MenuPanel {
	focused = false;
	private readonly bottomBorder = new DynamicBorder((line) => theme.fg("borderMuted", line));
	private selector?: SelectList;
	private generation = 0;
	private resolving = false;
	private back?: () => void;
	private scroll = 0;
	private detail?: string;

	constructor(
		private readonly connection: Pick<AgentConnection, "listDeferredQuestionnaires" | "resolveDeferredQuestionnaire">,
		private readonly redraw: () => void,
		private readonly rows: () => number,
		readonly close: () => void,
		private readonly reply: (
			form: OpenQuestionnaire,
			request: ResolveDeferredQuestionnaire,
			prefill?: string,
		) => void,
		private readonly openMarkdown: (form: OpenQuestionnaire, sessionId: string) => void,
	) {
		super({ title: "Deferred questions", inline: true });
		void this.refresh();
	}

	async refresh(openedId?: string): Promise<void> {
		if (this.resolving) return;
		const generation = ++this.generation;
		this.show("Reading open forms…", []);
		try {
			const inventory = await this.connection.listDeferredQuestionnaires();
			if (generation !== this.generation) return;
			if (!inventory) {
				this.show("The Questions tray is unavailable.", []);
				return;
			}
			const { forms, sessionId, leafId, omittedMessageCount } = inventory;
			const form = forms.find((entry) => entry.openedId === openedId);
			const list = () => {
				const now = Date.now();
				this.show(
					forms.length
						? `Select a form to review.${omittedMessageCount ? ` ${omittedMessageCount} older ${omittedMessageCount === 1 ? "message" : "messages"} not shown.` : ""}`
						: "No open forms on this branch.",
					forms.map((entry) => ({
						value: entry.openedId,
						label: deferredQuestionnaireTitle(entry),
						description: askedAge(entry.context?.askedAt, now),
					})),
					(item) => void this.refresh(item.value),
				);
			};
			if (!form) {
				list();
				return;
			}
			const target = { sessionId, leafId, openedId: form.openedId };
			this.show(
				`${keyText("tui.select.pageUp")}/${keyText("tui.select.pageDown")} scroll · ${keyText("tui.select.cancel")} back`,
				[
					{ value: "reply", label: "Reply" },
					// Trial actions; keep the existing reply and resolve paths.
					{ value: "discuss", label: "Discuss in chat" },
					{ value: "markdown", label: "Open as Markdown" },
					{ value: "answered", label: "Mark answered" },
					{ value: "dismissed", label: "Dismiss" },
				],
				({ value }) => {
					if (value === "reply" || value === "discuss") {
						this.close();
						this.reply(
							form,
							{ ...target, resolution: "answered" },
							value === "discuss" ? "walk me through this decision again in chat." : undefined,
						);
					} else if (value === "markdown") {
						this.openMarkdown(form, sessionId);
					} else if (value === "answered" || value === "dismissed") {
						void this.resolve(() =>
							this.connection.resolveDeferredQuestionnaire({ ...target, resolution: value }),
						);
					}
				},
				form,
			);
			this.back = list;
		} catch (error) {
			if (generation === this.generation) this.showError(error);
		}
	}

	private async resolve(commit: () => Promise<void>): Promise<void> {
		const generation = ++this.generation;
		this.resolving = true;
		this.show("Saving the form's status…", []);
		try {
			await commit();
		} catch (error) {
			if (this.generation === generation) this.showError(error);
			return;
		} finally {
			this.resolving = false;
		}
		if (this.generation === generation) await this.refresh();
	}

	private showError(error: unknown): void {
		this.show(
			`Could not update Questions: ${display(error instanceof Error ? error.message : String(error))}`,
			[{ value: "refresh", label: "Refresh forms" }],
			() => void this.refresh(),
		);
	}

	private show(
		message: string,
		rows: SelectItem[],
		select?: (item: SelectItem) => void,
		form?: OpenQuestionnaire,
	): void {
		this.clear();
		this.back = undefined;
		this.detail = undefined;
		this.scroll = 0;
		this.addChild(new Text(message, 0, 0));
		if (form) this.addDetails(form);
		this.selector = rows.length
			? new SelectList(rows, form ? rows.length : Math.max(1, this.panelRows() - 5), getSelectListTheme())
			: undefined;
		if (this.selector) {
			this.selector.onSelect = select;
			this.addChild(this.selector);
		}
		this.redraw();
	}

	private addDetails(form: OpenQuestionnaire): void {
		const context = form.context;
		const message =
			typeof context?.message === "string"
				? new Markdown(display(context.message, true), 1, 0, getMarkdownTheme(), {
						color: (text) => theme.fg("mdBody", text),
					})
				: undefined;
		const detail = [
			...(form.completed === 0 ? [] : [`${form.completed} ${form.completed === 1 ? "answer" : "answers"} saved`]),
			...form.questions.flatMap((question) => [
				display(`${question.label}: ${question.prompt}`),
				...question.options.map(
					(option) =>
						`  • ${display(option.label)}${option.recommended ? " (recommended)" : ""}${option.description ? ` — ${display(option.description)}` : ""}`,
				),
				...(question.allowOther ? ["  • Other answer allowed"] : []),
				"",
			]),
		].join("\n");
		this.detail = detail;
		this.addChild({
			invalidate: () => message?.invalidate(),
			render: (width) => {
				const note =
					context?.messageShortened === true
						? "Message shortened. See chat for the full text."
						: context?.messageOmitted === true
							? "Older message not shown. See chat for the full text."
							: undefined;
				const notice = note ? wrapTextWithAnsi(theme.fg("dim", note), width) : [];
				const lines = [...notice, ...(message?.render(width) ?? []), ...wrapTextWithAnsi(detail, width)];
				const size = this.detailRows();
				this.scroll = Math.min(this.scroll, Math.max(0, lines.length - size));
				return lines.slice(this.scroll, this.scroll + size);
			},
		});
	}

	private panelRows(): number {
		return Math.floor(this.rows() / 2);
	}

	private detailRows(): number {
		return Math.max(1, this.panelRows() - 9);
	}

	override render(width: number): string[] {
		return [...super.render(width), ...this.bottomBorder.render(width)];
	}

	handleInput(key: string): void {
		const keys = getKeybindings();
		if (keys.matches(key, "tui.select.cancel")) (this.back ?? this.close)();
		else if (this.detail && keys.matches(key, "tui.select.pageDown")) this.scroll += this.detailRows();
		else if (this.detail && keys.matches(key, "tui.select.pageUp"))
			this.scroll = Math.max(0, this.scroll - this.detailRows());
		else this.selector?.handleInput(key);
		this.redraw();
	}

	dispose(): void {
		this.generation++;
	}
}
