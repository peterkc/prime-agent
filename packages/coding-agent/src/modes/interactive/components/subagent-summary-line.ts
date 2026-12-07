import { type Component, type Focusable, getKeybindings, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentConnectionRlmChildAgentSnapshot } from "../../agent-connection/index.js";
import { collectSubagentDescendantSummaries } from "../../agents-view/agents-view-state.js";
import { type AgentRosterStatus, classifyAgentStatus } from "../../daemon/agent-roster.js";
import { classifySessionRosterStatus, type SessionSummary } from "../../daemon/daemon-session-list.js";
import { theme } from "../theme/theme.js";
import { keyText } from "./keybinding-hints.js";

export interface SubagentSummaryCounts {
	total: number;
	running: number;
	idle: number;
	inactive: number;
}

export function classifySubagentSnapshotStatus(child: AgentConnectionRlmChildAgentSnapshot): AgentRosterStatus {
	// Activity implies a live session; the in-process connection never stamps activeSessionId.
	const resident = child.activeSessionId !== undefined || child.activity !== undefined;
	const busy = child.status === "running" || child.status === "queued" || child.activity !== undefined;
	return classifyAgentStatus({
		resident,
		queuedChild: !resident && busy,
		busy,
	});
}

/** Status counts over every snapshot descending from `parentId`; the recursive roster carries the whole subtree. */
export function countSubtreeSubagentStatuses(
	children: Iterable<AgentConnectionRlmChildAgentSnapshot>,
	parentId: string | undefined,
): SubagentSummaryCounts {
	const counts: SubagentSummaryCounts = { total: 0, running: 0, idle: 0, inactive: 0 };
	const knownNodes = new Set<string | undefined>([parentId]);
	const pending = [...children].filter((child) => child.status !== "cancelled");
	let matched = true;
	while (matched) {
		matched = false;
		for (let index = pending.length - 1; index >= 0; index--) {
			const child = pending[index]!;
			if (!knownNodes.has(child.parentId)) continue;
			pending.splice(index, 1);
			matched = true;
			counts.total += 1;
			counts[classifySubagentSnapshotStatus(child)] += 1;
			knownNodes.add(child.id);
		}
	}
	return counts;
}

export function countRosterSubagentStatuses(
	summaries: Iterable<SessionSummary>,
	parent: { activeSessionId?: string | undefined; sessionId?: string | undefined; sessionFile?: string | undefined },
): SubagentSummaryCounts {
	const counts: SubagentSummaryCounts = { total: 0, running: 0, idle: 0, inactive: 0 };
	// The daemon roster spans every tree: count live rows in this session's subtree, at any depth.
	for (const child of collectSubagentDescendantSummaries(summaries, parent)) {
		if (child.lifecycle !== "live") continue;
		counts.total += 1;
		counts[child.rosterStatus ?? classifySessionRosterStatus(child)] += 1;
	}
	return counts;
}

interface ManageChip {
	readonly full: string;
	readonly compact: string;
	readonly role?: "success" | "warning" | "dim";
}

export interface ManageGroup {
	readonly id: string;
	readonly label: string;
	readonly chips: readonly ManageChip[];
	readonly action: { kind: "ready" | "unavailable"; open: () => void } | { kind: "displayOnly" };
}

export function subagentsManageGroup(counts: SubagentSummaryCounts, open?: () => void): ManageGroup {
	return {
		id: "subagents",
		label: "Subagents",
		chips: [
			{ full: `● ${counts.running} running`, compact: `● ${counts.running}`, role: "success" },
			{ full: `◐ ${counts.idle} idle`, compact: `◐ ${counts.idle}`, role: "warning" },
			{ full: `○ ${counts.inactive} inactive`, compact: `○ ${counts.inactive}`, role: "dim" },
		],
		action: open ? { kind: "ready", open } : { kind: "displayOnly" },
	};
}

function actionable(group: ManageGroup): boolean {
	return group.action.kind !== "displayOnly";
}

function chipText(chip: ManageChip, compact: boolean): string {
	const text = compact ? chip.compact : chip.full;
	return chip.role ? theme.fg(chip.role, text) : text;
}

function selected(text: string): string {
	// Truncation may inject ANSI resets; keep the background past them.
	return text
		.split("\x1b[0m")
		.map((segment) => theme.bg("selectedBg", segment))
		.join("\x1b[0m");
}

/** The prompt's shared manage tray and information row. */
export class SubagentSummaryLine implements Component, Focusable {
	focused = false;
	private groups: readonly ManageGroup[] = [];
	private selectedId: string | undefined;
	private get legacy(): boolean {
		return this.groups.length === 1 && this.groups[0]?.id === "subagents";
	}

	onCancel?: () => void;
	onChatAction?: (data: string) => void;

	constructor(
		private readonly getLocationLabel: () => string | undefined = () => undefined,
		private readonly getContextLabel: () => string | undefined = () => undefined,
		private readonly getOverrideLabel: () => string | undefined = () => undefined,
		private readonly getPickerOpen: () => boolean = () => false,
	) {}

	setGroups(groups: readonly ManageGroup[]): void {
		const index = this.groups.findIndex((group) => group.id === this.selectedId);
		this.groups = groups;
		if (groups.some((group) => group.id === this.selectedId && actionable(group))) return;
		const next = Math.max(0, index);
		this.selectedId = (groups.slice(next).find(actionable) ?? groups.slice(0, next).reverse().find(actionable))?.id;
	}

	selectFirst(): void {
		this.selectedId = this.groups.find(actionable)?.id;
	}

	isSelectable(width = Infinity): boolean {
		return (
			!this.getPickerOpen() && !this.getOverrideLabel() && (this.legacy || width > 2) && this.groups.some(actionable)
		);
	}

	handleInput(data: string): void {
		const keys = getKeybindings();
		if (!this.isSelectable()) {
			this.onCancel?.();
			return;
		}
		if (keys.matches(data, "tui.select.confirm") || (this.legacy && keys.matches(data, "app.agents.open"))) {
			const action = this.groups.find((group) => group.id === this.selectedId)?.action;
			if (action?.kind !== "displayOnly") action?.open();
			return;
		}
		if (
			keys.matches(data, "tui.select.up") ||
			keys.matches(data, "tui.select.cancel") ||
			(this.legacy && keys.matches(data, "app.agents.back"))
		) {
			this.onCancel?.();
			return;
		}
		if (!this.legacy) {
			const left = keys.matches(data, "tui.editor.cursorLeft");
			const right = keys.matches(data, "tui.editor.cursorRight");
			if (left || right) {
				const groups = this.groups.filter(actionable);
				const index = groups.findIndex((group) => group.id === this.selectedId);
				this.selectedId = groups[index + (left ? -1 : 1)]?.id ?? this.selectedId;
				return;
			}
			if (
				keys.matches(data, "tui.editor.cursorDown") ||
				keys.matches(data, "tui.select.down") ||
				keys.matches(data, "app.subagents.focus")
			)
				return;
		}
		this.onChatAction?.(data);
	}

	render(width: number): string[] {
		if (this.focused && !this.isSelectable(width)) this.onCancel?.();
		if (this.getPickerOpen()) return [];
		const lines = this.renderInfoLine(width);
		const group = this.groups[0];
		if (!group || width < (this.legacy ? 2 : 3)) return lines;
		const inner = width - 2;
		const label = theme.fg("accent", this.groups.length === 1 ? group.label.toLowerCase() : "manage");
		const top = truncateToWidth(
			`${theme.fg("border", "╭─ ")}${label}${theme.fg("border", ` ${"─".repeat(Math.max(0, inner - 3 - visibleWidth(label)))}╮`)}`,
			width,
			"…",
		);
		const confirm = keyText("tui.select.confirm");
		const down = keyText("tui.editor.cursorDown", { primaryOnly: true });
		const hint = !this.groups.some(actionable)
			? ""
			: this.focused
				? this.legacy
					? `${confirm}/${keyText("app.agents.open")} open`
					: `${confirm} open`
				: `${down} select`;
		let content: string;
		if (this.legacy) {
			const counts = group.chips.map((chip) => chipText(chip, false)).join("   ");
			const gap = Math.max(1, inner - 2 - visibleWidth(counts) - visibleWidth(hint));
			const body = truncateToWidth(` ${counts}${" ".repeat(gap)}${theme.fg("dim", hint)} `, inner, "…");
			content = body + " ".repeat(Math.max(0, inner - visibleWidth(body)));
			if (this.focused) content = selected(content);
		} else {
			content = this.renderGroups(inner, hint, this.focused ? confirm : down);
			content += " ".repeat(Math.max(0, inner - visibleWidth(content)));
		}
		lines.push(
			top,
			`${theme.fg("border", "│")}${content}${theme.fg("border", "│")}`,
			theme.fg("border", `╰${"─".repeat(inner)}╯`),
		);
		return lines;
	}

	private renderGroups(width: number, hint: string, shortHint: string): string {
		const groups = this.groups;
		const multi = groups.length > 1;
		const active =
			(this.focused ? groups.find((group) => group.id === this.selectedId) : groups.find(actionable)) ?? groups[0];
		const chips = (group: ManageGroup, compact: boolean) =>
			group.action.kind === "unavailable"
				? "unavailable"
				: group.chips.map((chip) => chipText(chip, compact)).join(" ");
		const mark = (group: ManageGroup, text: string) => (this.focused && group === active ? selected(text) : text);
		const body = (compact: boolean, inactiveChips = true) =>
			groups
				.map((group) => {
					const status = inactiveChips || group === active ? chips(group, compact) : "";
					const title = multi || !status ? group.label : "";
					return mark(group, [title, status].filter(Boolean).join(": "));
				})
				.join(theme.fg("border", " │ "));
		const navigation =
			multi && this.focused
				? `${keyText("tui.editor.cursorLeft")}/${keyText("tui.editor.cursorRight")} group   `
				: "";
		const full = body(false);
		for (const [row, help, padding] of [
			[full, hint ? navigation + hint : "", " "],
			[full, hint ? shortHint : "", ""],
			[full, "", ""],
			[body(true), "", ""],
			[body(true, false), "", ""],
		] as const) {
			const line = `${padding}${row}${help ? `  ${theme.fg("dim", help)}` : ""}${padding}`;
			if (visibleWidth(line) <= width) return line;
		}
		if (!multi) return mark(active, truncateToWidth(chips(active, true), width, "…"));
		const position = ` ${groups.indexOf(active) + 1}/${groups.length}`;
		const status = `: ${chips(active, true)}`;
		const labelWidth = width - visibleWidth(status + position);
		if (labelWidth > 0) return mark(active, truncateToWidth(active.label, labelWidth, "…") + status) + position;
		return mark(active, truncateToWidth(`${active.label}${status}`, width, "…"));
	}

	private renderInfoLine(width: number): string[] {
		const overrideLabel = this.getOverrideLabel()?.trim();
		const locationLabel = this.getLocationLabel()?.trim();
		const contextLabel = this.getContextLabel()?.trim();
		const left = overrideLabel || locationLabel || "";
		if (!left && !contextLabel) return [];
		const safeWidth = Math.max(1, width);
		const right = contextLabel ?? "";
		const gap = left && right ? 2 : 0;
		const rightWidth = Math.min(visibleWidth(right), Math.max(0, safeWidth - gap));
		const leftWidth = Math.max(0, safeWidth - rightWidth - gap);
		const renderedLeft = truncateToWidth(left, leftWidth, "…");
		const renderedRight = truncateToWidth(right, rightWidth, "…");
		const padding = Math.max(0, safeWidth - visibleWidth(renderedLeft) - visibleWidth(renderedRight));
		return [theme.fg("muted", `${renderedLeft}${" ".repeat(padding)}${renderedRight}`)];
	}

	invalidate(): void {
		// Render output is derived from counts and focus state.
	}
}
