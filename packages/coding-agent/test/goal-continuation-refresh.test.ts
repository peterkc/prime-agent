import { type Context, type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, onTestFinished } from "vitest";
import { createGoalContextMessage } from "../src/core/goals.js";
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

describe("goal continuation delivery-time refresh", () => {
	it("#268: kickoff and continuation end provider input with the single current reminder", async () => {
		const h = await goalSession();
		const requests: string[][] = [];
		h.setResponses([fauxAssistantMessage("Earlier answer.")]);
		await h.session.prompt("Earlier question.");
		const record = (context: Context) => {
			requests.push(context.messages.filter((message) => message.role === "user").map(getMessageText));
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
		const reminder = expect.stringContaining("<objective>\nship the artifact\n</objective>");
		expect(first.slice(-2)).toEqual(["Earlier question.", reminder]);
		expect(first.filter((text) => text.startsWith("[goal: "))).toHaveLength(1);
		expect(second).toEqual([...first.slice(0, -1), "[earlier goal turn]", first.at(-1)]);
	});

	it("review: projects the same fallback across successive compacted requests", async () => {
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
		expect(seen).toEqual(Array(3).fill(expect.stringContaining("<objective>\nship the artifact\n</objective>")));
		expect(new Set(seen).size).toBe(1);
	});

	it("#268: puts one current reminder next to the latest input across cue, image follow-up and cue", async () => {
		const h = await goalSession();
		const requests: Context["messages"][] = [];
		h.setResponses([
			(context) => {
				requests.push(context.messages);
				return fauxAssistantMessage("Earlier answer.");
			},
		]);
		await h.session.prompt("Earlier question.");
		const usage: number[] = [];
		const record = (context: Context) => {
			requests.push(context.messages);
			usage.push(h.session.goalState.tokensUsed);
		};
		const ordinaryInput = "Inspect the attachment";
		await confirmGoal(h, "ship the artifact", [
			async (context) => {
				record(context);
				await h.session.followUp(ordinaryInput, [image], { resumeIfIdle: true });
				return fauxAssistantMessage("First goal step.");
			},
			(context) => {
				record(context);
				h.session.setMeshFollowUpPending(false);
				return fauxAssistantMessage("Image inspected.");
			},
			(context) => {
				record(context);
				h.session.setMeshFollowUpPending(true);
				return fauxAssistantMessage("Second goal step.");
			},
		]);
		expect(requests).toHaveLength(4);
		expect(usage[1]).toBeGreaterThan(usage[0]);
		const [noGoal, first, ordinary, last] = requests;
		const reminders = (request: Context["messages"]) =>
			request.map(getMessageText).filter((text) => text.startsWith("[goal: "));
		const bytes = (request: Context["messages"]) => request.map((message) => JSON.stringify(message));
		const history = first.slice(0, -1);
		const reminder = getMessageText(first.at(-1));
		expect(reminders(noGoal)).toEqual([]);
		expect(history.slice(-2).map(getMessageText)).toEqual(["Earlier question.", "Earlier answer."]);
		expect(reminder).toContain("<objective>\nship the artifact\n</objective>");
		expect(reminders(first)).toEqual([reminder]);
		for (const request of [ordinary, last]) {
			expect(bytes(request.slice(0, history.length))).toEqual(bytes(history));
			expect(reminders(request)).toEqual([reminder]);
		}
		expect(ordinary.slice(-2).map(getMessageText)).toEqual([ordinaryInput, reminder]);
		expect(ordinary.at(-2)?.content).toEqual([{ type: "text", text: ordinaryInput }, image]);
		expect(getMessageText(ordinary[history.length])).toBe("[earlier goal turn]");
		expect(getMessageText(last.at(-1))).toBe(reminder);
		expect(bytes(last.slice(0, -2))).toEqual(bytes(ordinary.slice(0, -1)));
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
				return fauxAssistantMessage("replacement step");
			},
		]);
		expect(observed).toHaveLength(1);
		const [request] = observed;
		expect(request.map(getMessageText)).toEqual([
			"[earlier goal turn]",
			"[earlier goal turn]",
			expect.stringContaining("<objective>\nwrite the release notes\n</objective>"),
		]);
		expect(request[0].content).toContainEqual(image);
		expect(getMessageText(request[2])).not.toContain("tokens used: 123\n");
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
					const ordinary = { role: "user", content: "Continue with the retained work.", timestamp: 1 } as const;
					observed.push((await h.session.agent.convertToLlm([summary, historical, ordinary])).map(getMessageText));
					return fauxAssistantMessage("one step after compaction");
				},
			]);
			expect(observed).toEqual([
				[
					expect.stringContaining("compacted history"),
					"[earlier goal turn]",
					"Continue with the retained work.",
					expect.stringContaining("<objective>\nship the artifact\n</objective>"),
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
