import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createGoalContextMessage } from "../src/core/goals.js";
import { createHarness, getMessageText, type Harness } from "./suite/harness.js";

async function goalSession() {
	const h = await createHarness();
	onTestFinished(h.cleanup);
	h.session.handleGoalHostRequest("goal.create", { objective: "ship the artifact" });
	return h;
}

describe("goal continuation delivery-time refresh", () => {
	it("#268: refreshes current accounting, keeps images and leaves the durable reminder unchanged", async () => {
		const { session } = await goalSession();
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;
		const reminder = createGoalContextMessage({ ...session.goalState, tokensUsed: 358_712 }, "continuation", [image]);

		const request = await session.agent.convertToLlm([reminder, reminder]);
		expect(request.map(getMessageText).filter((text) => text.startsWith("[goal: "))).toEqual([
			expect.stringContaining("tokens used: 0"),
		]);
		expect(request.at(-1)?.content).toContainEqual(image);
		expect(getMessageText(reminder)).toContain("tokens used: 358712");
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
				expect(h.session.goalState.status).toBe("paused");
			},
		},
		{ action: "clear", change: (h: Harness) => h.session.prompt("/goal clear") },
	])("#268: does not deliver an old reminder after $action", async ({ change }) => {
		const h = await goalSession();
		const reminder = createGoalContextMessage(h.session.goalState, "continuation");
		await change(h);

		const request = await h.session.agent.convertToLlm([reminder, fauxAssistantMessage("reply")]);
		expect(request.map(getMessageText)).toEqual(["[earlier goal turn]", "reply"]);
	});

	it("#268: keeps the replacement objective instead of replaying the previous goal", async () => {
		const h = await goalSession();
		const stale = createGoalContextMessage(h.session.goalState, "continuation");
		await h.session.prompt("/goal clear");
		h.session.handleGoalHostRequest("goal.create", { objective: "write the release notes" });
		const current = createGoalContextMessage(h.session.goalState, "objective_updated");

		const request = await h.session.agent.convertToLlm([stale, current]);
		expect(request.map(getMessageText)).toEqual([
			"[earlier goal turn]",
			expect.stringContaining("<untrusted_objective>\nwrite the release notes\n</untrusted_objective>"),
		]);
		expect(getMessageText(request[1])).toBe(getMessageText(current));
	});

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
