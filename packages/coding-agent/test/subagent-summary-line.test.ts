import { getKeybindings, setKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.js";
import type { AgentConnectionRlmChildAgentSnapshot } from "../src/modes/agent-connection/types.js";
import type { SessionSummary } from "../src/modes/daemon/daemon-session-list.js";
import {
	countRosterSubagentStatuses,
	countSubtreeSubagentStatuses,
	SubagentSummaryLine,
	subagentsManageGroup,
} from "../src/modes/interactive/components/subagent-summary-line.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";

function child(
	id: string,
	status: AgentConnectionRlmChildAgentSnapshot["status"],
	overrides: Partial<AgentConnectionRlmChildAgentSnapshot> = {},
): AgentConnectionRlmChildAgentSnapshot {
	return { id, label: id, status, sessionDir: `/tmp/${id}`, ...overrides };
}

function summary(id: string, overrides: Partial<SessionSummary>): SessionSummary {
	return {
		id,
		sessionId: id,
		lifecycle: "live",
		runtimeKind: "subagent",
		rlmChildId: id,
		...overrides,
	} as SessionSummary;
}

describe("subagent status projections", () => {
	it("counts the whole snapshot subtree using running, idle, and inactive projections", () => {
		const children = [
			child("running", "running"),
			child("queued", "queued"),
			child("active", "done", { activity: { kind: "writing" } }),
			child("heartbeat", "done", { activeSessionId: "heartbeat-session" }),
			child("idle-done", "done", { activeSessionId: "idle-done-session" }),
			child("idle-error", "error", { activeSessionId: "idle-error-session" }),
			child("inactive-done", "done"),
			child("inactive-error", "error"),
			child("cancelled", "cancelled"),
			child("grandchild", "running", { parentId: "running" }),
			child("great-grandchild", "done", { activeSessionId: "gg-session", parentId: "grandchild" }),
			child("foreign", "running", { parentId: "stranger" }),
		];

		expect(countSubtreeSubagentStatuses(children, undefined)).toEqual({
			total: 10,
			running: 4,
			idle: 4,
			inactive: 2,
		});
	});

	it("counts the whole roster subtree, not just direct children", () => {
		const rows = [
			summary("c1", { parentSessionId: "root-session", rosterStatus: "idle" }),
			summary("gc1", { activeSessionId: "gc1-active", parentSessionId: "c1", rosterStatus: "running" }),
			summary("gg1", { parentActiveSessionId: "gc1-active", rosterStatus: "running" }),
			summary("ac1", { lifecycle: "archived", parentSessionId: "root-session", rosterStatus: "inactive" }),
			summary("ag1", { parentSessionId: "ac1", rosterStatus: "running" }),
			summary("f1", { parentSessionId: "other-root", rosterStatus: "running" }),
		];

		expect(countRosterSubagentStatuses(rows, { sessionId: "root-session" })).toEqual({
			total: 4,
			running: 3,
			idle: 1,
			inactive: 0,
		});
	});
});

describe("manage tray", () => {
	it("traverses in display order, consumes edges and opens only the selected group", () => {
		initTheme("dark", false);
		const previous = getKeybindings();
		setKeybindings(new KeybindingsManager());
		try {
			const tray = new SubagentSummaryLine();
			const openAgents = vi.fn();
			const openQuestions = vi.fn();
			const agents = subagentsManageGroup({ total: 1, running: 1, idle: 0, inactive: 0 }, openAgents);
			const questions = {
				id: "questions",
				label: "Questions",
				chips: [{ full: "2 open", compact: "2" }],
				action: { kind: "ready", open: openQuestions },
			} as const;
			tray.setGroups([agents, questions]);
			const wide = tray.render(100).join("\n");
			expect(wide).toMatch(/Subagents:.*Questions:/);
			tray.focused = true;
			tray.selectFirst();
			tray.handleInput("\x1b[D");
			tray.handleInput("\x1b[C");
			tray.handleInput("\x1b[C");
			expect(openAgents).not.toHaveBeenCalled();
			expect(openQuestions).not.toHaveBeenCalled();
			const narrow = tray.render(22);
			expect(narrow.join("\n")).toMatch(/Questions:.*2\/2/);
			expect(narrow.every((line) => visibleWidth(line) <= 22)).toBe(true);
			tray.handleInput("\r");
			expect(openQuestions).toHaveBeenCalledTimes(1);
			tray.setGroups([agents]);
			tray.handleInput("\x1b[C");
			expect(openAgents).toHaveBeenCalledTimes(1);
			tray.setGroups([questions]);
			expect(tray.render(50).join("\n")).toMatch(/questions.*\n.*2 open/);
			tray.handleInput("\x1b[C");
			expect(openQuestions).toHaveBeenCalledTimes(1);
		} finally {
			setKeybindings(previous);
		}
	});

	it("keeps a focused Subagents tray active when the override hint appears", () => {
		initTheme("dark", false);
		const previous = getKeybindings();
		setKeybindings(new KeybindingsManager());
		try {
			let override: string | undefined;
			const tray = new SubagentSummaryLine(undefined, undefined, () => override);
			const open = vi.fn();
			const cancel = vi.fn(() => {
				tray.focused = false;
			});
			tray.onCancel = cancel;
			tray.setGroups([subagentsManageGroup({ total: 1, running: 1, idle: 0, inactive: 0 }, open)]);
			tray.focused = true;
			override = "to queue message";
			expect(tray.render(80).join("\n")).toContain(override);
			tray.handleInput("\r");
			expect(cancel).not.toHaveBeenCalled();
			expect(open).toHaveBeenCalledOnce();
		} finally {
			setKeybindings(previous);
		}
	});

	it("keeps Subagents-only bindings and does not focus display-only or hidden groups", () => {
		initTheme("dark", false);
		const previous = getKeybindings();
		setKeybindings(
			new KeybindingsManager({
				"app.agents.open": "ctrl+f",
				"app.agents.back": "ctrl+b",
				"tui.select.confirm": "ctrl+s",
				"tui.select.up": "ctrl+p",
				"tui.select.cancel": "ctrl+g",
			}),
		);
		try {
			let picker = false;
			const tray = new SubagentSummaryLine(undefined, undefined, undefined, () => picker);
			const open = vi.fn();
			const cancel = vi.fn();
			tray.onCancel = cancel;
			const counts = { total: 1, running: 1, idle: 0, inactive: 0 };
			tray.setGroups([subagentsManageGroup(counts)]);
			expect(tray.isSelectable()).toBe(false);
			expect(tray.render(80).join("\n")).toContain("1 running");
			tray.setGroups([subagentsManageGroup(counts, open)]);
			tray.focused = true;
			tray.selectFirst();
			for (const key of ["\x06", "\x13", "\x02", "\x10", "\x07"]) tray.handleInput(key);
			expect(open).toHaveBeenCalledTimes(2);
			expect(cancel).toHaveBeenCalledTimes(3);
			picker = true;
			expect(tray.render(80)).toEqual([]);
			expect(tray.isSelectable()).toBe(false);
		} finally {
			setKeybindings(previous);
		}
	});
});
