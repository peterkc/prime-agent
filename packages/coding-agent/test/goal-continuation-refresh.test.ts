import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { createGoalContextMessage, type GoalContextKind, type GoalState } from "../src/core/goals.js";
import { createCompactionSummaryMessage } from "../src/core/messages.js";
import { createHarness, getMessageText, type Harness } from "./suite/harness.js";

const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;

async function goalSession() {
	const h = await createHarness();
	onTestFinished(h.cleanup);
	h.session.handleGoalHostRequest("goal.create", { objective: "ship the artifact" });
	return h;
}

describe("goal continuation queued-delivery guards", () => {
	const refresh = Reflect.get(AgentSession.prototype, "_refreshGoalContextMessageAtDelivery") as (
		this: { _goalState: GoalState },
		message: AgentMessage,
	) => void;
	const active: GoalState = {
		active: true,
		status: "active",
		goalId: "goal-1",
		objective: "ship the artifact",
		tokensUsed: 800,
		timeUsedSeconds: 0,
		continuationsUsed: 1,
	};

	it.each<{
		readonly name: string;
		readonly state?: GoalState;
		readonly kind?: GoalContextKind;
		readonly customType?: string;
	}>([
		{ name: "another goal id", state: { ...active, goalId: "goal-2" } },
		{ name: "inactive goal", state: { ...active, active: false, status: "paused" } },
		{ name: "budget_limit kind", kind: "budget_limit" },
		{ name: "objective_updated kind", kind: "objective_updated" },
		{ name: "non-goal custom message", customType: "unrelated_type" },
	])("leaves $name unchanged", ({ state = active, kind = "continuation", customType }) => {
		const reminder = createGoalContextMessage({ ...active, tokensUsed: 100 }, kind);
		const message = { ...reminder, customType: customType ?? reminder.customType };
		const before = structuredClone(message);

		refresh.call({ _goalState: state }, message);

		expect(message).toEqual(before);
	});
});

describe("goal continuation delivery-time refresh", () => {
	it("#268: refreshes queued accounting once at delivery and preserves the image", async () => {
		const h = await goalSession();
		const queuedAt = h.session.goalState.tokensUsed;
		const reminder = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		const received: Array<{ text: string[]; tokensUsed: number; hasImage: boolean }> = [];
		const beforeDelivery: string[][] = [];
		h.setResponses([
			async (context) => {
				beforeDelivery.push(context.messages.map(getMessageText).filter((text) => text.startsWith("[goal: ")));
				await h.session.sendCustomMessage(reminder, { deliverAs: "followUp" });
				return fauxAssistantMessage("charge usage before the queued continuation is delivered");
			},
			(context) => {
				received.push({
					text: context.messages.map(getMessageText).filter((text) => text.startsWith("[goal: ")),
					tokensUsed: h.session.goalState.tokensUsed,
					hasImage: context.messages.some(
						(message) =>
							Array.isArray(message.content) &&
							message.content.some((block) => block.type === "image" && block.data === image.data),
					),
				});
				return fauxAssistantMessage("stop the fixture", { stopReason: "aborted" });
			},
		]);
		await h.session.prompt("start working");
		await h.session.waitForHeadlessIdle();

		expect(beforeDelivery).toEqual([[]]);
		expect(received).toHaveLength(1);
		const [{ text, tokensUsed, hasImage }] = received;
		expect(tokensUsed).toBeGreaterThan(queuedAt);
		expect(text).toEqual([expect.stringContaining(`tokens used: ${tokensUsed}\n`)]);
		expect(hasImage).toBe(true);
		expect(getMessageText(reminder)).toContain(`tokens used: ${queuedAt}\n`);
	});

	it.each([
		{ action: "pause", change: (h: Harness) => h.session.prompt("/goal pause") },
		{
			action: "stop",
			change: async (h: Harness) => {
				h.setResponses([
					() => {
						h.session.requestAbort({ userStop: true });
						return fauxAssistantMessage("interrupted");
					},
				]);
				await h.session.prompt("start");
				await h.session.waitForIdle();
			},
		},
	])("#268: does not project new goal context after $action", async ({ change }) => {
		const h = await goalSession();
		const reminder = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		await change(h);

		expect(h.session.goalState.status).toBe("paused");
		const summary = createCompactionSummaryMessage("fixture summary", 100, "2026-01-01T00:00:00.000Z");
		const withoutReminder = await h.session.agent.convertToLlm([summary]);
		const withHistory = await h.session.agent.convertToLlm([summary, reminder]);
		expect(withoutReminder).toHaveLength(1);
		expect(withHistory.map(getMessageText)).toEqual([getMessageText(withoutReminder[0]), getMessageText(reminder)]);
		expect(withHistory[1].content).toContainEqual(image);
	});

	it("#268: replaces a cleared goal reminder with an image-preserving placeholder", async () => {
		const h = await goalSession();
		const reminder = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		await h.session.prompt("/goal clear");

		const request = await h.session.agent.convertToLlm([reminder, fauxAssistantMessage("reply")]);
		expect(request.map(getMessageText)).toEqual(["[earlier goal turn]", "reply"]);
		expect(request[0].content).toContainEqual(image);
	});

	it("#268: keeps the replacement objective instead of replaying the previous goal", async () => {
		const h = await goalSession();
		const stale = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		await h.session.prompt("/goal clear");
		h.session.handleGoalHostRequest("goal.create", { objective: "write the release notes" });
		const current = createGoalContextMessage({ ...h.session.goalState, tokensUsed: 123 }, "objective_updated");

		const request = await h.session.agent.convertToLlm([stale, current]);
		expect(request.map(getMessageText)).toEqual([
			"[earlier goal turn]",
			expect.stringContaining("<untrusted_objective>\nwrite the release notes\n</untrusted_objective>"),
		]);
		expect(request[0].content).toContainEqual(image);
		expect(getMessageText(request[1])).toContain("tokens used: 123\n");
	});

	it.each([
		{ kind: "continuation", matches: true },
		{ kind: "objective_updated", matches: false },
		{ kind: "budget_limit", matches: false },
	] as const)(
		"#268: projects exactly one current reminder after compaction with a $kind reminder",
		async ({ kind, matches }) => {
			const { session } = await goalSession();
			const summary = createCompactionSummaryMessage("compacted history", 100, "2026-01-01T00:00:00.000Z");
			const other = createGoalContextMessage(
				matches ? session.goalState : { ...session.goalState, goalId: "old-goal", objective: "obsolete task" },
				kind,
			);
			const request = await session.agent.convertToLlm([summary, other]);
			expect(request.map(getMessageText)).toEqual([
				expect.stringContaining("compacted history"),
				matches ? getMessageText(other) : expect.stringContaining("<objective>\nship the artifact\n</objective>"),
				...(matches ? [] : ["[earlier goal turn]"]),
			]);
		},
	);

	it("keeps the budget-limit alert unchanged while the goal remains budget-limited", async () => {
		const h = await createHarness({ initialGoal: { objective: "ship the artifact", tokenBudget: 1 } });
		onTestFinished(h.cleanup);
		h.setResponses([fauxAssistantMessage("first response"), fauxAssistantMessage("budget acknowledged")]);
		await h.session.prompt("start");
		await h.session.waitForHeadlessIdle();
		expect(h.session.goalState.status).toBe("budget_limited");
		const budget = createGoalContextMessage({ ...h.session.goalState, tokensUsed: 1 }, "budget_limit");
		const request = await h.session.agent.convertToLlm([budget]);
		expect(request.map(getMessageText)).toEqual([getMessageText(budget)]);
	});
});
