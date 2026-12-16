import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type Context, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { AgentSession } from "../src/core/agent-session.js";
import { createGoalContextMessage, type GoalContextKind, type GoalState } from "../src/core/goals.js";
import { createCompactionSummaryMessage } from "../src/core/messages.js";
import { createHarness, getMessageText, type Harness } from "./suite/harness.js";
import { createDeferred } from "./suite/scheduling.js";

const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" } as const;

async function goalSession() {
	const h = await createHarness({ persistSession: true });
	onTestFinished(h.cleanup);
	h.session.setMeshFollowUpPending(true);
	return h;
}

async function confirmGoal(h: Harness, objective: string, responses: FauxResponseFactory[] = [], tokenBudget?: number) {
	const settled = createDeferred();
	h.setResponses([
		fauxAssistantMessage(
			JSON.stringify({
				criteria: [{ id: "file", kind: "artifact", path: "result" }],
				exclusions: [],
				stopAndAsk: [],
			}),
		),
		...responses,
	]);
	await h.session.promptFromGoalEditor(`/goal ${objective}`, undefined, {
		editor: async () => JSON.stringify({ objective, doneCondition: "result exists", maxTurns: 4, tokenBudget }),
		confirm: async () => true,
		notify: () => {},
		settled: settled.resolve,
	});
	await settled.promise;
	await h.session.waitForSessionInputIdle();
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
	it("review: two goal requests preserve the sent prefix and refresh only the new reminder", async () => {
		const h = await goalSession();
		const requests: string[][] = [];
		const record = (context: Context) => {
			const goal = h.session.goalState;
			requests.push(context.messages.map(getMessageText));
			expect(
				requests
					.at(-1)!
					.filter((text) => text.startsWith("[goal: "))
					.at(-1),
			).toContain(`turns used: ${goal.turnsUsed} / 4`);
			return fauxAssistantMessage("Keep going.");
		};
		h.session.setMeshFollowUpPending(false);
		await confirmGoal(h, "ship the artifact", [
			record,
			(context) => {
				const reply = record(context);
				h.session.setMeshFollowUpPending(true);
				return reply;
			},
		]);
		expect(requests).toHaveLength(2);
		const [first, second] = requests;
		expect(second.slice(0, first.length)).toEqual(first);
		const [earlier, newest] = second.filter((text) => text.startsWith("[goal: "));
		expect(earlier).toContain("turns used: 1 / 4");
		expect(newest).toContain("turns used: 2 / 4");
	});

	it("review: freezes the fallback across requests until the native compaction ID changes", async () => {
		const h = await goalSession();
		const seen: string[] = [];
		const project = async () => {
			const tail = h.sessionManager.getLeafId()!;
			if (seen.length !== 1) h.sessionManager.appendCompaction("fixture summary", tail, 100);
			const summary = createCompactionSummaryMessage("fixture summary", 100, "2026-01-01T00:00:00.000Z");
			const request = await h.session.agent.convertToLlm([summary]);
			seen.push(getMessageText(request[1]));
		};
		h.session.setMeshFollowUpPending(false);
		await confirmGoal(h, "ship the artifact", [
			async () => {
				await project();
				return fauxAssistantMessage("First step.");
			},
			async () => {
				await project();
				await project();
				h.session.setMeshFollowUpPending(true);
				return fauxAssistantMessage("Second step.");
			},
		]);
		expect(seen).toHaveLength(3);
		expect(seen[0]).toContain("turns used: 1 / 4");
		expect(seen[1]).toBe(seen[0]);
		expect(seen[2]).toContain("turns used: 2 / 4");
	});

	it("#268: refreshes queued accounting once at delivery and preserves the image", async () => {
		const h = await goalSession();
		const ordinary: string[][] = [];
		h.setResponses([
			(context) => {
				ordinary.push(context.messages.map(getMessageText).filter((text) => text.startsWith("[goal: ")));
				return fauxAssistantMessage("ordinary reply");
			},
		]);
		await h.session.prompt("ordinary question");
		const queue = Reflect.get(h.session, "_runOrQueueGoalContext") as (images: [typeof image]) => void;
		const received: Array<{ text: string[]; tokensUsed: number; hasImage: boolean }> = [];
		const queued: Array<{ text: string; tokensUsed: number }> = [];
		await confirmGoal(h, "ship the artifact", [
			() => {
				const { tokensUsed } = h.session.goalState;
				const reminder = createGoalContextMessage(h.session.goalState, "continuation", [image]);
				queued.push({ text: getMessageText(reminder), tokensUsed });
				queue.call(h.session, [image]);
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
		expect(ordinary).toEqual([[]]);
		expect(queued).toHaveLength(1);
		expect(received).toHaveLength(1);
		const [{ text, tokensUsed, hasImage }] = received;
		expect(tokensUsed).toBeGreaterThan(queued[0].tokensUsed);
		expect(text).toEqual([
			expect.stringContaining("turns used: 1 / 4"),
			expect.stringContaining(`tokens used: ${tokensUsed}\n`),
		]);
		expect(hasImage).toBe(true);
		expect(queued[0].text).toContain(`tokens used: ${queued[0].tokensUsed}\n`);
	});

	it.each(["pause", "stop"] as const)("#268: does not project new goal context after %s", async (action) => {
		const h = await goalSession();
		await confirmGoal(h, "ship the artifact", [() => fauxAssistantMessage("one step")]);
		const reminder = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		if (action === "pause") {
			await h.session.promptFromGoalEditor("/goal pause");
		} else {
			h.setResponses([
				() => {
					h.session.requestAbort({ userStop: true });
					return fauxAssistantMessage("interrupted");
				},
			]);
			await h.session.prompt("start");
			await h.session.waitForSessionInputIdle();
		}
		expect(h.session.goalState.status).toBe("paused");
		const summary = createCompactionSummaryMessage("fixture summary", 100, "2026-01-01T00:00:00.000Z");
		const withoutReminder = await h.session.agent.convertToLlm([summary]);
		const withHistory = await h.session.agent.convertToLlm([summary, reminder]);
		expect(withoutReminder).toHaveLength(1);
		expect(withHistory.map(getMessageText)).toEqual([getMessageText(withoutReminder[0]), "[earlier goal turn]"]);
		expect(withHistory[1].content).toContainEqual(image);
	});

	it("#268: replaces a cleared goal reminder with an image-preserving placeholder", async () => {
		const h = await goalSession();
		await confirmGoal(h, "ship the artifact", [() => fauxAssistantMessage("one step")]);
		const reminder = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		await h.session.promptFromGoalEditor("/goal clear");
		const request = await h.session.agent.convertToLlm([reminder, fauxAssistantMessage("reply")]);
		expect(request.map(getMessageText)).toEqual(["[earlier goal turn]", "reply"]);
		expect(request[0].content).toContainEqual(image);
	});

	it("#268: keeps the replacement objective instead of replaying the previous goal", async () => {
		const h = await goalSession();
		await confirmGoal(h, "ship the artifact", [() => fauxAssistantMessage("one step")]);
		const stale = createGoalContextMessage(h.session.goalState, "continuation", [image]);
		await h.session.promptFromGoalEditor("/goal clear");
		const observed: Array<Awaited<ReturnType<typeof h.session.agent.convertToLlm>>> = [];
		await confirmGoal(h, "write the release notes", [
			async () => {
				const state = h.session.goalState;
				const current = createGoalContextMessage({ ...state, tokensUsed: 123 }, "objective_updated");
				const request = await h.session.agent.convertToLlm([stale, current]);
				observed.push(request);
				expect(getMessageText(request[1])).toContain(`tokens used: ${state.tokensUsed}\n`);
				return fauxAssistantMessage("replacement step");
			},
		]);
		expect(observed).toHaveLength(1);
		const [request] = observed;
		expect(request.map(getMessageText)).toEqual([
			"[earlier goal turn]",
			expect.stringContaining("<objective>\nwrite the release notes\n</objective>"),
		]);
		expect(request[0].content).toContainEqual(image);
		expect(getMessageText(request[1])).not.toContain("tokens used: 123\n");
	});

	it.each([
		{ kind: "continuation", matches: true },
		{ kind: "objective_updated", matches: false },
		{ kind: "budget_limit", matches: false },
	] as const)(
		"#268: projects one current reminder after compaction with a $kind reminder",
		async ({ kind, matches }) => {
			const h = await goalSession();
			const observed: string[][] = [];
			await confirmGoal(h, "ship the artifact", [
				async () => {
					const state = h.session.goalState;
					const summary = createCompactionSummaryMessage("compacted history", 100, "2026-01-01T00:00:00.000Z");
					const historical = createGoalContextMessage(
						matches ? state : { ...state, goalId: "old-goal", objective: "obsolete task" },
						kind,
					);
					observed.push((await h.session.agent.convertToLlm([summary, historical])).map(getMessageText));
					return fauxAssistantMessage("one step after compaction");
				},
			]);
			expect(observed).toEqual([
				[
					expect.stringContaining("compacted history"),
					expect.stringContaining("<objective>\nship the artifact\n</objective>"),
					...(matches ? [] : ["[earlier goal turn]"]),
				],
			]);
		},
	);

	it("#268: a historical budget alert stays neutral and cannot wake an exhausted goal", async () => {
		const h = await goalSession();
		await confirmGoal(h, "ship the artifact", [() => fauxAssistantMessage("unexpected goal request")], 1);
		await h.session.waitForHeadlessIdle();
		expect(h.session.goalState.status).toBe("budget_limited");
		expect(h.getPendingResponseCount()).toBe(1);
		const budget = createGoalContextMessage({ ...h.session.goalState, tokensUsed: 1 }, "budget_limit");
		const request = await h.session.agent.convertToLlm([budget]);
		expect(request.map(getMessageText)).toEqual(["[earlier goal turn]"]);
	});
});
