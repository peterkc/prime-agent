import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import stripAnsi from "strip-ansi";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isRefinementOutcomeMessage } from "../../src/core/messages.js";
import {
	getLocalHarnessStateDir,
	loadHarnessState,
	type RefinementEdit,
	type RefinementProposal,
	saveHarnessState,
} from "../../src/core/refinement/index.js";
import { RefinementOutcomeMessageComponent } from "../../src/modes/interactive/components/refinement-outcome-message.js";
import { initTheme } from "../../src/modes/interactive/theme/theme.js";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.js";
import { createDeferred } from "./scheduling.js";

type SerializedInternals = {
	_shouldStopAfterTurn(context: {
		message: { stopReason?: string; content: unknown[]; role: string; usage?: unknown; timestamp?: number };
		toolResults: unknown[];
		context: unknown;
		newMessages: unknown[];
	}): Promise<boolean>;
	_shouldStopForThresholdCompaction(context: unknown): Promise<boolean>;
	_runSerializedRefineCheckpoint(): Promise<void>;
	_runSerializedRefine(options: { instructions?: string; global?: boolean }, source: "auto" | "self"): Promise<void>;
	_consumeSerializedBackgroundPlan(consume: (result: unknown) => Promise<boolean>): Promise<string>;
	_planRefine(options: { instructions?: string; global?: boolean }, signal: AbortSignal): Promise<unknown>;
	_applyRefine(
		plan: unknown,
		options: { instructions?: string; global?: boolean },
		abort: AbortController,
	): Promise<unknown>;
	_createPreparedTurnAction(
		schedule: "steer",
		text: string,
		images: undefined,
		options: Record<string, never>,
	): unknown;
	_admitSessionInput(action: unknown, options?: { wake?: boolean }): { accepted: boolean };
	_assistantTurnsSinceAutoRefine: number;
	_lastAutoRefineReviewAt: number;
	_autoRefineBranchVersion: number;
	_serializedPlanInFlight?: Promise<unknown>;
	_maybeStartSerializedBackgroundPlan(): void;
	_invalidatePendingAutoRefineForBranchChange(): Promise<void>;
	_rebuildSystemPrompt(tools: string[]): string;
	_drainPendingRefinementForDisposal(): Promise<void>;
	_autoRefineOperations: Set<Promise<void>>;
};

function emptyRefinementResult() {
	return {
		id: "refine_test",
		summary: "test refinement",
		rationale: "test rationale",
		expectedOutcome: "test outcome",
		appliedEdits: [],
		harnessStatePath: "/tmp/harness_state.json",
	};
}

function makeCtx(text: string) {
	return {
		message: {
			stopReason: "stop",
			content: [{ type: "text" as const, text }],
			role: "assistant",
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
			timestamp: Date.now(),
		},
		toolResults: [],
		context: {},
		newMessages: [],
	};
}

function proposedEdits(edits: RefinementEdit[]): RefinementProposal {
	return { summary: "Record results", rationale: "Observed results", expectedOutcome: "Keep useful context", edits };
}

const allEntryKinds: RefinementEdit[] = [
	{ action: "create", kind: "memory", id: "fact", title: "Known fact", content: "Observed content" },
	{ action: "create", kind: "prompt", id: "rule", title: "Working rule", content: "Rule content" },
	{
		action: "create",
		kind: "skill",
		id: "utility",
		title: "Utility skill",
		content: "Skill content",
		reference: { type: "python", import: "example", callable: "run" },
		arguments: {},
	},
	{ action: "create", kind: "subagent", id: "role", title: "Worker role", content: "Role content" },
];

function localEntries(harness: Harness) {
	const dir = getLocalHarnessStateDir(harness.sessionManager.getSessionArtifactDir());
	if (!dir) throw new Error("Expected a persisted session");
	return loadHarnessState(dir, "local").entries;
}

describe("Serialized refine", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	async function serialized(
		options: { turnInterval?: number; compact?: boolean; cooldownMs?: number } & Pick<
			HarnessOptions,
			"extensionFactories"
		> = {},
	) {
		const reviewer = vi.fn(async () => ({ shouldRefine: true, rationale: "test", instructions: "test" }));
		const harness = await createHarness({
			persistSession: true,
			serializedRefine: true,
			settings: {
				...(options.compact ? { compaction: { keepRecentTokens: 1 } } : {}),
				autoRefine: {
					enabled: true,
					turnInterval: options.turnInterval ?? 1,
					compact: options.compact,
					cooldownMs: options.cooldownMs ?? 0,
				},
			},
			extensionFactories: options.extensionFactories,
			autoRefineReviewer: reviewer,
		});
		harnesses.push(harness);
		return { harness, reviewer, internals: harness.session as unknown as SerializedInternals };
	}

	it("max concurrent primary/refinement model requests is one in serialized mode", async () => {
		const { internals } = await serialized();
		internals._assistantTurnsSinceAutoRefine = 1;

		let applyInFlight = false;
		let resolveApply: () => void = () => {};
		const applyPromise = new Promise<void>((resolve) => {
			resolveApply = resolve;
		});
		vi.spyOn(internals, "_planRefine").mockResolvedValue({ id: "p", proposal: { edits: [] } });
		vi.spyOn(internals, "_applyRefine").mockImplementation(async () => {
			applyInFlight = true;
			await applyPromise;
			applyInFlight = false;
			return emptyRefinementResult();
		});

		// The agent loop cannot start the next model request while the
		// checkpoint (and its apply) is still running.
		const checkpointPromise = internals._shouldStopAfterTurn(makeCtx("test"));
		await new Promise<void>((resolve) => setTimeout(resolve, 10));
		expect(applyInFlight).toBe(true);

		resolveApply();
		await checkpointPromise;
		expect(applyInFlight).toBe(false);
	});

	it("never deadlocks: serialized checkpoint does not call waitForIdle or _maybeAutoRefine", async () => {
		const { harness, internals } = await serialized();
		vi.spyOn(internals, "_planRefine").mockResolvedValue({ id: "p", proposal: { edits: [] } });
		const applyRefine = vi.spyOn(internals, "_applyRefine").mockResolvedValue(emptyRefinementResult());

		// Simulate "active" agent state (as during a tool loop).
		(harness.session.agent.state as { isStreaming: boolean }).isStreaming = true;
		internals._assistantTurnsSinceAutoRefine = 1;

		const timeout = new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error("Serialized checkpoint deadlocked")), 5000),
		);
		await Promise.race([internals._runSerializedRefineCheckpoint(), timeout]);

		expect(applyRefine).toHaveBeenCalledTimes(1);
		expect(internals._assistantTurnsSinceAutoRefine).toBe(0);
	});

	it("real message_end/turn_end ordering: threshold planning starts and applies before next model turn", async () => {
		// Real agent.prompt() with faux responses: message_end must increment the
		// counter before the serialized checkpoint checks the threshold.
		const { harness, internals, reviewer } = await serialized({ turnInterval: 2 });
		const planSpy = vi
			.spyOn(internals, "_planRefine")
			.mockResolvedValue({ id: "p", proposal: { edits: [] } } as never);
		const applySpy = vi.spyOn(internals, "_applyRefine").mockResolvedValue(emptyRefinementResult());

		harness.setResponses([fauxAssistantMessage("response 1")]);
		const counterBefore = internals._assistantTurnsSinceAutoRefine;
		await harness.session.prompt("test prompt");
		expect(internals._assistantTurnsSinceAutoRefine).toBe(counterBefore + 1);

		harness.setResponses([fauxAssistantMessage("response 2")]);
		await harness.session.prompt("test prompt 2");

		expect(applySpy).toHaveBeenCalled();
		expect(internals._assistantTurnsSinceAutoRefine).toBe(0);
		expect(reviewer).toHaveBeenCalledTimes(1);
		expect(planSpy).toHaveBeenCalledTimes(1);
	});

	it("steering waits for interval refine and threshold compaction boundaries", async () => {
		const { internals } = await serialized();
		internals._admitSessionInput(internals._createPreparedTurnAction("steer", "steer", undefined, {}));

		let planResolved = false;
		let applyFinished = false;
		vi.spyOn(internals, "_planRefine").mockImplementation(async () => {
			await new Promise<void>((resolve) => setTimeout(resolve, 20));
			planResolved = true;
			return { id: "p", proposal: { edits: [] } };
		});
		vi.spyOn(internals, "_applyRefine").mockImplementation(async () => {
			expect(planResolved).toBe(true);
			await new Promise<void>((resolve) => setTimeout(resolve, 10));
			applyFinished = true;
			return emptyRefinementResult();
		});
		const compactionSpy = vi.spyOn(internals, "_shouldStopForThresholdCompaction").mockImplementation(async () => {
			expect(applyFinished).toBe(true);
			return true;
		});

		internals._assistantTurnsSinceAutoRefine++;
		internals._maybeStartSerializedBackgroundPlan();
		await new Promise<void>((resolve) => setTimeout(resolve, 10));

		// The checkpoint drains the background plan before compaction fires,
		// so the compaction model call cannot overlap an in-flight refine.
		const result = await internals._shouldStopAfterTurn(makeCtx("turn"));

		expect(compactionSpy).toHaveBeenCalledTimes(1);
		expect(result).toBe(true);
		expect(internals._assistantTurnsSinceAutoRefine).toBe(0);
	});

	it("branch navigation with in-flight serialized plan: aborts signal, no apply", async () => {
		const { internals } = await serialized();
		const applySpy = vi.spyOn(internals, "_applyRefine").mockResolvedValue(emptyRefinementResult());

		let planSignal: AbortSignal | undefined;
		vi.spyOn(internals, "_planRefine").mockImplementation(async (_opts: unknown, signal: AbortSignal) => {
			planSignal = signal;
			if (signal.aborted) throw new Error("Plan aborted by branch change");
			await new Promise<void>((_, reject) => {
				signal.addEventListener("abort", () => reject(new Error("aborted")));
			}).catch(() => undefined);
			if (signal.aborted) throw new Error("Plan aborted by branch change");
			return { id: "p", proposal: { edits: [] } };
		});

		internals._assistantTurnsSinceAutoRefine++;
		internals._maybeStartSerializedBackgroundPlan();
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		expect(internals._serializedPlanInFlight).toBeDefined();
		expect(planSignal).toBeDefined();

		await internals._invalidatePendingAutoRefineForBranchChange();

		expect(internals._autoRefineBranchVersion).toBeGreaterThan(0);
		expect(internals._serializedPlanInFlight).toBeUndefined();

		await internals._runSerializedRefineCheckpoint();
		expect(applySpy).not.toHaveBeenCalled();
	});

	it("a stop while refine_complete extensions run still ends the run for listeners (#825)", async () => {
		const hookStarted = createDeferred<void>();
		const releaseHook = createDeferred<void>();
		const { harness, internals } = await serialized({
			extensionFactories: [
				(pi) => {
					pi.on("refine_complete", async () => {
						hookStarted.resolve();
						await releaseHook.promise;
					});
				},
			],
		});
		vi.spyOn(internals, "_planRefine").mockResolvedValue({
			id: "refine_stopped",
			proposal: proposedEdits([{ action: "create", kind: "memory", id: "kept", title: "Kept", content: "Kept" }]),
		});
		harness.setResponses([fauxAssistantMessage("answer")]);

		const run = harness.session.prompt("go");
		await hookStarted.promise;
		const stop = harness.session.abort();
		await harness.session.agent.waitForIdle();
		releaseHook.resolve();
		await Promise.all([run, stop]);

		expect(harness.eventsOfType("agent_end")).toHaveLength(1);
		expect(harness.eventsOfType("refine_complete")).toHaveLength(1);
		expect(localEntries(harness).memory.kept?.content).toBe("Kept");
		expect(harness.session.isStreaming).toBe(false);
	});

	it("a message that an extension sends on agent_end after such a stop waits for the user (#825)", async () => {
		const hookStarted = createDeferred<void>();
		const releaseHook = createDeferred<void>();
		const sent = createDeferred<void>();
		const { harness, internals } = await serialized({
			extensionFactories: [
				(pi) => {
					pi.on("refine_complete", async () => {
						hookStarted.resolve();
						await releaseHook.promise;
					});
					pi.on("agent_end", () => {
						pi.sendUserMessage("from the extension", { deliverAs: "followUp" });
						sent.resolve();
					});
				},
			],
		});
		vi.spyOn(internals, "_planRefine").mockResolvedValue({
			id: "refine_stopped",
			proposal: proposedEdits([{ action: "create", kind: "memory", id: "kept", title: "Kept", content: "Kept" }]),
		});
		harness.setResponses([fauxAssistantMessage("answer"), fauxAssistantMessage("unwanted")]);

		const run = harness.session.prompt("go");
		await hookStarted.promise;
		harness.session.requestAbort({ userStop: true });
		await harness.session.agent.waitForIdle();
		await sent.promise;
		releaseHook.resolve();
		await run;
		await harness.session.waitForIdle({ headless: true });

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.session.getFollowUpMessages()).toEqual(["from the extension"]);
	});

	it("non-mocked apply pipeline: harness state persisted, prompt untouched, notice emitted", async () => {
		// Only _planRefine is mocked; the real _applyRefine runs.
		const { harness, internals } = await serialized();
		vi.spyOn(internals, "_planRefine").mockResolvedValue({
			id: "refine_p0_test",
			proposal: {
				summary: "P0 test refinement",
				rationale: "testing non-mocked apply",
				expectedOutcome: "memory entry persisted",
				edits: [
					{ action: "create", kind: "memory", title: "apply pipeline memory", content: "applied content" },
					{ action: "update", kind: "memory", id: "missing-memory", title: "Missing", content: "Rejected edit" },
				],
			},
		} as never);
		const rebuildSpy = vi.spyOn(internals, "_rebuildSystemPrompt");
		const extensionEmit = vi.spyOn(harness.session.extensionRunner, "emit");
		let refineCompleteEmitted = false;
		harness.session.subscribe((event) => {
			if (event.type === "refine_complete") refineCompleteEmitted = true;
		});

		const promptBefore = harness.session.agent.state.systemPrompt;
		await internals._runSerializedRefine({ instructions: "add a memory" }, "self");

		// The cache pin: applying a refinement never rebuilds or swaps the prompt.
		expect(rebuildSpy).not.toHaveBeenCalled();
		expect(harness.session.agent.state.systemPrompt).toBe(promptBefore);
		const notice = harness.session.messages.find(
			(message) => message.role === "custom" && message.customType === "refinement_notice",
		);
		expect(getMessageText(notice)).toMatch(/^\[self-refinement\]\n\n/);

		const localDir = getLocalHarnessStateDir(harness.sessionManager.getSessionArtifactDir());
		expect(localDir).toBeDefined();
		if (localDir) {
			const state = loadHarnessState(localDir, "local");
			const memoryEntry = Object.values(state.entries.memory ?? {}).find((m) => m.title === "apply pipeline memory");
			expect(memoryEntry?.content).toBe("applied content");
		}

		// refine_complete reports only successfully applied edits to extensions.
		expect(refineCompleteEmitted).toBe(true);
		expect(extensionEmit).toHaveBeenCalledWith(expect.objectContaining({ type: "refine_complete", appliedEdits: 1 }));
	});

	it("saves and rolls back only facts from a mixed interval background plan (peterkc/prime-agent#432)", async () => {
		const { harness, internals, reviewer } = await serialized();
		const before = localEntries(harness);
		const planner = vi.spyOn(internals, "_planRefine").mockResolvedValue({
			id: "mixed-plan",
			proposal: proposedEdits([
				...allEntryKinds,
				{ action: "update", kind: "memory", id: "fact", title: "Known fact", content: "Updated fact" },
				{ action: "create", kind: "memory", id: "old", title: "Old fact", content: "Old content" },
				{ action: "delete", kind: "memory", id: "old" },
			]),
		});
		harness.setResponses([fauxAssistantMessage("Ready")]);
		await harness.session.prompt("Record what we learned");

		expect(reviewer).toHaveBeenCalledWith(
			expect.objectContaining({ reason: "turn_interval" }),
			expect.any(AbortSignal),
		);
		expect(localEntries(harness)).toEqual({
			...before,
			memory: { fact: expect.objectContaining({ content: "Updated fact" }) },
		});
		const [round] = harness.eventsOfType("refine_complete");
		expect(round?.result.appliedEdits.map(({ kind, applied }) => [kind, applied])).toEqual([
			["memory", true],
			["prompt", false],
			["skill", false],
			["subagent", false],
			["memory", true],
			["memory", true],
			["memory", true],
		]);
		const outcome = harness.session.messages.find(isRefinementOutcomeMessage);
		for (const dropped of [
			"create prompt [rule] Working rule: Rule content",
			"create skill [utility] Utility skill: Skill content",
			"create subagent [role] Worker role: Role content",
		]) {
			expect(outcome?.content).toContain(`${dropped} (not saved, ask the user)`);
		}

		planner.mockRestore();
		const rollback = await harness.session.refine({ rollbackId: "mixed-plan" });
		expect(rollback.appliedEdits.map(({ kind }) => kind)).toEqual(["memory", "memory", "memory", "memory"]);
		expect(localEntries(harness)).toEqual(before);
	});

	it("reports extension-replaced compaction proposals with only dropped edits and keeps working (peterkc/prime-agent#432)", async () => {
		const { harness, internals, reviewer } = await serialized({
			compact: true,
			turnInterval: 5,
			cooldownMs: 60_000,
			extensionFactories: [
				(pi) => {
					pi.on("session_before_refine", ({ preparation }) => ({
						proposal: proposedEdits(
							preparation.trigger === "auto"
								? [
										{
											action: "update",
											kind: "prompt",
											id: "local:rule",
											title: "Proposed rule",
											content: "New instructions",
										},
										{ action: "delete", kind: "prompt", id: "rule" },
									]
								: [allEntryKinds[1]!],
						),
					}));
					pi.on("session_before_compact", ({ preparation }) => ({
						compaction: {
							summary: "Earlier work",
							firstKeptEntryId: preparation.firstKeptEntryId,
							tokensBefore: preparation.tokensBefore,
						},
					}));
				},
			],
		});
		await harness.session.refine();
		const before = localEntries(harness);
		harness.setResponses([
			fauxAssistantMessage("First"),
			fauxAssistantMessage("Second"),
			fauxAssistantMessage("After compaction"),
		]);
		await harness.session.prompt("Start");
		await harness.session.prompt("Continue");
		await harness.session.compact();
		await harness.session.prompt("Continue after compaction");

		expect(reviewer).toHaveBeenCalledWith(expect.objectContaining({ reason: "compact" }), expect.any(AbortSignal));
		expect(localEntries(harness)).toEqual(before);
		const outcome = harness.session.messages.filter(isRefinementOutcomeMessage).at(-1);
		if (!outcome) throw new Error("Expected the automatic refinement outcome");
		initTheme("dark");
		const view = new RefinementOutcomeMessageComponent(outcome);
		const render = () => stripAnsi(view.render(120).join("\n"));
		expect(render()).toContain("2 changes not saved, ask the user");
		view.setExpanded(true);
		for (const action of ["update", "delete"]) {
			expect(render()).toContain(`${action} local prompt \`rule\`: not saved, ask the user`);
		}
		expect(render()).toContain("New instructions");
		const dropped = [
			"update prompt [rule] Proposed rule: New instructions (not saved, ask the user)",
			"delete prompt [rule] Working rule: Rule content (not saved, ask the user)",
		];

		let modelInput: string[] = [];
		harness.setResponses([
			(context) => {
				modelInput = context.messages.map(getMessageText);
				return fauxAssistantMessage("Back to work");
			},
		]);
		await harness.session.prompt("Next task");
		expect(modelInput.filter((text) => text.startsWith("[auto-refinement]"))).toEqual([
			expect.stringContaining(dropped.map((text) => `- ${text}`).join("\n")),
		]);
		expect(getMessageText(harness.session.messages.filter((message) => message.role === "assistant").at(-1))).toBe(
			"Back to work",
		);
		expect(internals._lastAutoRefineReviewAt).toBeGreaterThan(0);
		expect(reviewer).toHaveBeenCalledTimes(1);
		expect(harness.eventsOfType("refine_failed")).toEqual([]);
	});

	it.each(["user", "self"] as const)(
		"still saves and deletes every kind for %s refinement (peterkc/prime-agent#432)",
		async (source) => {
			const { harness, internals } = await serialized({ turnInterval: 99 });
			const plan = vi.spyOn(internals, "_planRefine");
			const before = localEntries(harness);
			for (const action of ["create", "delete"] as const) {
				plan.mockResolvedValue({
					id: `${source}-${action}`,
					proposal: proposedEdits(allEntryKinds.map((edit) => ({ ...edit, action }))),
				});
				if (source === "user") {
					await harness.session.refine();
				} else {
					harness.setResponses([
						() => {
							expect(harness.session.handleRefineHostRequest("refine.run").scheduled).toBe(true);
							return fauxAssistantMessage("Ready");
						},
					]);
					await harness.session.prompt(`Please ${action} the entries`);
				}
				const expected = action === "create" ? allEntryKinds.map(({ id }) => id).sort() : [];
				expect(Object.values(localEntries(harness)).flatMap(Object.keys).sort()).toEqual(expected);
			}
			expect(localEntries(harness)).toEqual(before);
			const notices = harness.session.messages.filter(
				(message) => message.role === "custom" && message.customType === "refinement_notice",
			);
			expect(notices.map((notice) => getMessageText(notice).split("\n")[0])).toEqual([
				`[${source}-refinement]`,
				`[${source}-refinement]`,
			]);
		},
	);

	it("serialized same-entry harness write: concurrent kernel write rejected via baselineState", async () => {
		const { harness, internals } = await serialized();
		const localDir = getLocalHarnessStateDir(harness.sessionManager.getSessionArtifactDir());
		expect(localDir).toBeDefined();
		if (!localDir) return;
		const seedState = loadHarnessState(localDir, "local");
		seedState.entries.memory ??= {};
		seedState.entries.memory.shared = {
			id: "shared",
			kind: "memory",
			title: "Shared",
			content: "planning baseline",
			path: "general",
			scope: "local",
			reference: {},
			arguments: {},
			metadata: {},
			source: "refine",
			created_at: new Date().toISOString(),
			updated_at: new Date().toISOString(),
			version: 1,
		};
		saveHarnessState(localDir, seedState);

		let releasePlan: (() => void) | undefined;
		const planGate = new Promise<void>((resolve) => {
			releasePlan = resolve;
		});
		let planStarted: (() => void) | undefined;
		const planStartedPromise = new Promise<void>((resolve) => {
			planStarted = resolve;
		});
		const baselineState = loadHarnessState(localDir, "local");
		vi.spyOn(internals, "_planRefine").mockImplementation(async () => {
			planStarted?.();
			await planGate;
			return {
				id: "refine_conflict_test",
				proposal: {
					summary: "Update shared memory",
					rationale: "planned update",
					expectedOutcome: "updated",
					edits: [
						{ action: "update", kind: "memory", id: "shared", title: "Shared", content: "stale planned content" },
					],
				},
				baselineState,
			} as never;
		});

		const refinePromise = internals._runSerializedRefine({ instructions: "update shared memory" }, "self");
		await planStartedPromise;

		// Concurrent kernel harness write while planning is in flight.
		const concurrentState = loadHarnessState(localDir, "local");
		const sharedEntry = concurrentState.entries.memory?.shared;
		expect(sharedEntry).toBeDefined();
		if (sharedEntry) {
			sharedEntry.content = "concurrent kernel content";
			sharedEntry.version++;
		}
		saveHarnessState(localDir, concurrentState);

		releasePlan?.();
		await refinePromise;

		const finalState = loadHarnessState(localDir, "local");
		expect(finalState.entries.memory?.shared?.content).toBe("concurrent kernel content");
	});

	it("consumes a serialized background plan only once across concurrent drains", async () => {
		const harness = await createHarness({ persistSession: true, serializedRefine: true });
		harnesses.push(harness);
		const internals = harness.session as unknown as SerializedInternals;
		let resolvePlan: (value: unknown) => void = () => {};
		internals._serializedPlanInFlight = new Promise((resolve) => {
			resolvePlan = resolve;
		});
		let releaseProcessing: () => void = () => {};
		const processing = new Promise<void>((resolve) => {
			releaseProcessing = resolve;
		});
		const firstConsumer = vi.fn(async (result: unknown) => {
			expect(result).toEqual({ status: "skip" });
			await processing;
			return false;
		});
		const secondConsumer = vi.fn(async () => false);

		const first = internals._consumeSerializedBackgroundPlan(firstConsumer);
		const second = internals._consumeSerializedBackgroundPlan(secondConsumer);
		expect(internals._serializedPlanInFlight).toBeDefined();
		resolvePlan({ status: "skip" });
		await vi.waitFor(() => expect(firstConsumer).toHaveBeenCalledOnce());

		let secondSettled = false;
		void second.then(() => {
			secondSettled = true;
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(secondSettled).toBe(false);

		releaseProcessing();
		await expect(first).resolves.toBe("continue");
		await expect(second).resolves.toBe("waited");
		expect(secondConsumer).not.toHaveBeenCalled();
	});

	it("disposal waits for the checkpoint owner to finish applying a claimed plan", async () => {
		const harness = await createHarness({ persistSession: true, serializedRefine: true });
		harnesses.push(harness);
		const internals = harness.session as unknown as SerializedInternals;
		let resolvePlan: (value: unknown) => void = () => {};
		internals._serializedPlanInFlight = new Promise((resolve) => {
			resolvePlan = resolve;
		});
		internals._assistantTurnsSinceAutoRefine = 1;
		let releaseApply: () => void = () => {};
		const applyBlocked = new Promise<void>((resolve) => {
			releaseApply = resolve;
		});
		const apply = vi.spyOn(internals, "_applyRefine").mockImplementation(async () => {
			await applyBlocked;
			return emptyRefinementResult();
		});

		const checkpoint = internals._runSerializedRefineCheckpoint();
		const drain = internals._drainPendingRefinementForDisposal();
		resolvePlan({
			status: "plan",
			plan: { id: "claimed-plan", proposal: { edits: [] } },
			options: {},
			abort: new AbortController(),
			branchVersion: internals._autoRefineBranchVersion,
		});
		await vi.waitFor(() => expect(apply).toHaveBeenCalledOnce());

		let drainSettled = false;
		void drain.then(() => {
			drainSettled = true;
		});
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(drainSettled).toBe(false);

		releaseApply();
		await Promise.all([checkpoint, drain]);
		expect(apply).toHaveBeenCalledOnce();
		expect(internals._assistantTurnsSinceAutoRefine).toBe(0);
	});

	it("waits for an interactive auto-refine operation before disposal drain continues", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		const internals = harness.session as unknown as SerializedInternals;
		let releaseOperation: () => void = () => {};
		const operation = new Promise<void>((resolve) => {
			releaseOperation = resolve;
		});
		internals._autoRefineOperations.add(operation);
		let settled = false;
		const drain = internals._drainPendingRefinementForDisposal().then(() => {
			settled = true;
		});

		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		expect(settled).toBe(false);
		releaseOperation();
		await drain;
		expect(settled).toBe(true);
	});
});
