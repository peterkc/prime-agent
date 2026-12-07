import { getKeybindings, type SelectItem, SelectList, Text, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import stripAnsi from "strip-ansi";
import type { AgentConnection } from "../../agent-connection/types.js";
import { getSelectListTheme } from "../theme/theme.js";
import { keyText } from "./keybinding-hints.js";
import { MenuPanel } from "./menu-panel.js";

function display(text: string): string {
	return [...stripAnsi(text)]
		.filter((char) => {
			const code = char.charCodeAt(0);
			return char === "\n" || (code >= 32 && (code < 127 || code > 159));
		})
		.join("");
}

export class DeferredQuestionsPanel extends MenuPanel {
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
	) {
		super({ title: "Deferred questions" });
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
			const { forms, sessionId, leafId } = inventory;
			const form = forms.find((entry) => entry.openedId === openedId);
			const list = () =>
				this.show(
					forms.length ? "Answer in chat, then mark the form answered here." : "No open forms on this branch.",
					forms.map((entry) => ({
						value: entry.openedId,
						label: `${entry.completed}/${entry.questions.length} completed · ${display(entry.questions.map(({ label }) => label).join(", ")).replaceAll("\n", " ")}`,
					})),
					(item) => void this.refresh(item.value),
				);
			if (!form) {
				list();
				return;
			}
			this.show(
				`${keyText("tui.select.pageUp")}/${keyText("tui.select.pageDown")} scroll · Answer in chat`,
				[
					{ value: "back", label: "Back to forms" },
					{ value: "answered", label: "Mark answered" },
					{ value: "dismissed", label: "Dismiss" },
				],
				({ value }) => {
					if (value === "back") list();
					else if (value === "answered" || value === "dismissed") {
						void this.resolve(() =>
							this.connection.resolveDeferredQuestionnaire({
								sessionId,
								leafId,
								openedId: form.openedId,
								resolution: value,
							}),
						);
					}
				},
			);
			this.back = list;
			this.detail = form.questions
				.flatMap((question) => [
					display(`${question.label}: ${question.prompt}`),
					...question.options.map(
						(option) =>
							`  • ${display(option.label)}${option.recommended ? " (recommended)" : ""}${option.description ? ` — ${display(option.description)}` : ""}`,
					),
					...(question.allowOther ? ["  • Other answer allowed"] : []),
					"",
				])
				.join("\n");
			this.addChild({
				invalidate() {},
				render: (width) => {
					const lines = this.detail!.split("\n").flatMap((line) => wrapTextWithAnsi(line, width));
					const size = this.detailRows();
					this.scroll = Math.min(this.scroll, Math.max(0, lines.length - size));
					return lines.slice(this.scroll, this.scroll + size);
				},
			});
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

	private show(message: string, rows: SelectItem[], select?: (item: SelectItem) => void): void {
		this.clear();
		this.back = undefined;
		this.detail = undefined;
		this.scroll = 0;
		this.addChild(new Text(message, 0, 0));
		this.selector = rows.length
			? new SelectList(rows, Math.max(1, this.rows() - 8), getSelectListTheme())
			: undefined;
		if (this.selector) {
			this.selector.onSelect = select;
			this.addChild(this.selector);
		}
		this.redraw();
	}

	private detailRows(): number {
		return Math.max(1, this.rows() - 10);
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
