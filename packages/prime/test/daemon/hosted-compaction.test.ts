import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	contentText,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
	ENV_AGENT_DIR,
	ENV_PREFIX,
	ModelRuntime,
	resolveLocations,
	withResolvedLocations,
} from "@earendil-works/pi-coding-agent";
import { expect, it, type TestContext, vi } from "vitest";
import { openHostedSession } from "../../src/daemon/worker.ts";
import { manifestPathIn, snapshotPathIn } from "../../src/kernel/state-snapshot.ts";

const oldTurn = "Older conversation to summarize";
const firstLocal = "local before compact";
const currentLocal = "local after request";
const firstGlobal = "global before compact";
const editedGlobal = "global after edit";
const currentGlobal = "global after reopen";
const summary = "Hosted fixture summary";
const failedSummary = "Hosted fixture summary failed";

function pythonCell(code: string) {
	return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
}

function modelText(context: TranscriptContext) {
	return context.messages.map((message) => contentText(message.content));
}

function seedHarness(path: string, content: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		JSON.stringify({
			schema: 1,
			entries: { memory: { "scope-fixture": { title: "Fixture memory", content } } },
			refinements: [],
		}),
	);
}

function projectedDigest(messages: readonly string[]) {
	const matches = messages.flatMap((text, index) => (text.startsWith("[harness-digest]") ? [{ text, index }] : []));
	expect(matches).toHaveLength(1);
	return matches[0];
}

async function fixture({ onTestFinished }: TestContext, legacy = false) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "hc-")));
	let opened: Awaited<ReturnType<typeof openHostedSession>> | undefined;
	onTestFinished(async () => {
		try {
			await opened?.close("restart");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	const agentDir = join(dir, "agent");
	mkdirSync(agentDir);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			compaction: { enabled: false, keepRecentTokens: 600, reserveTokens: 2500 },
			retry: { enabled: false, provider: { maxRetries: 0 } },
			cacheWarming: "off",
		}),
	);
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	vi.stubEnv(`${ENV_PREFIX}_HOME`, join(dir, "product"));
	vi.stubEnv(`${ENV_PREFIX}_KERNEL_PYTHON`, undefined);
	vi.stubEnv(
		`${ENV_PREFIX}_KERNEL_VENV`,
		process.env[`${ENV_PREFIX}_KERNEL_VENV`] ?? fileURLToPath(new URL("../../runtime/.venv", import.meta.url)),
	);
	if (legacy) {
		// Link dependencies into a separate site-packages without an editable import path or compact.
		const { kernelVenv, kernelPython } = resolveLocations();
		const [site, basePython] = execFileSync(
			kernelPython.path,
			["-P", "-c", "import sys, sysconfig; print(sysconfig.get_path('purelib')); print(sys._base_executable)"],
			{ encoding: "utf8" },
		)
			.trim()
			.split(/\r?\n/);
		const venv = join(dir, "legacy-venv");
		const python = join(venv, relative(kernelVenv.path, kernelPython.path));
		const legacySite = join(venv, relative(kernelVenv.path, site!));
		mkdirSync(dirname(python), { recursive: true });
		mkdirSync(legacySite, { recursive: true });
		writeFileSync(join(venv, "pyvenv.cfg"), `home = ${dirname(basePython!)}\ninclude-system-site-packages = false\n`);
		symlinkSync(basePython!, python, "file");
		const runtimePackages = new Set(["rlm", "agent_message", "agent_observe", "rlm_heartbeat"]);
		for (const name of readdirSync(site!)) {
			if (runtimePackages.has(name) || name === "compact" || name === "_editable_impl_prime_agent_runtime.pth")
				continue;
			const source = join(site!, name);
			symlinkSync(source, join(legacySite, name), statSync(source).isDirectory() ? "junction" : "file");
		}
		for (const name of runtimePackages) {
			symlinkSync(
				fileURLToPath(new URL(`../../runtime/src/${name}`, import.meta.url)),
				join(legacySite, name),
				"junction",
			);
		}
		vi.stubEnv(`${ENV_PREFIX}_KERNEL_VENV`, venv);
	}
	const locations = resolveLocations();
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({
		authPath: locations.files.auth.path,
		modelsPath: locations.files.models.path,
	});
	modelRuntime.registerNativeProvider(faux.provider);
	const model = faux.getModel();
	const descriptor = {
		activeSessionId: randomUUID(),
		cwd: dir,
		sessionPath: join(dir, "session.jsonl"),
		model: `${model.provider}/${model.id}`,
	};
	async function open(mode: "create" | "reopen") {
		opened = await withResolvedLocations(locations, () =>
			openHostedSession({ descriptor, agentDir, modelRuntime, mode, selection: { model } }),
		);
		return opened;
	}
	const { session, inputController, close } = await open("create");
	return {
		dir,
		session,
		inputController,
		faux,
		close,
		reopen: () => open("reopen"),
		sessionDir: join(locations.sessionArtifacts, session.sessionId),
		globalState: join(locations.harness, "harness_state.json"),
	};
}

it.for(["succeeded", "failed"] as const)(
	"preserves hosted harness and Python scratch when compaction %s",
	async (outcome, ctx) => {
		const { session, inputController, faux, close, reopen, sessionDir, globalState } = await fixture(ctx);
		const localState = join(sessionDir, "harness", "harness_state.json");
		seedHarness(localState, firstLocal);
		seedHarness(globalState, firstGlobal);
		let firstContext: string[] = [];
		let afterEdits: string[] = [];
		faux.setResponses([
			(context) => {
				firstContext = modelText(context);
				return pythonCell(`
scratch_value = [3, 5, 8]
scratch_index = {"scratch_value": "fixture numbers"}
rlm.harness.update("memory", "scope-fixture", "Fixture local", "${currentLocal}")
rlm.harness.update("memory", "scope-fixture", "Fixture global", "${editedGlobal}", global_=True)
rlm.harness.record_refinement("intentional edit", ["keep fixture numbers"], outcome="reviewed manually")
print("fixture initialized")
`);
			},
			(context) => {
				afterEdits = modelText(context);
				return fauxAssistantMessage("Earlier answer");
			},
		]);
		await session.prompt(oldTurn);
		await inputController.waitForIdle();
		const savedGlobal = readFileSync(globalState, "utf8");
		expect(savedGlobal).toContain(editedGlobal);
		expect(readFileSync(localState, "utf8")).toContain(currentLocal);
		const firstDigest = projectedDigest(firstContext);
		expect(firstDigest.text).toContain(firstLocal);
		expect(firstDigest.text).toContain(firstGlobal);
		expect(projectedDigest(afterEdits)).toEqual(firstDigest);
		const transitions: string[] = [];
		const stopObserving = session.subscribe((event) => {
			if (event.type === "tool_execution_end") transitions.push(event.isError ? "cell failed" : "cell finished");
			if (event.type === "compaction_end") {
				transitions.push(event.result?.summary ?? event.errorMessage ?? "unexpected compaction outcome");
			}
		});
		let beforeRequest: string[] = [];
		let summarized: string[] = [];
		let continued: string[] = [];
		let savedAtRequest: string | undefined;
		faux.setResponses([
			(context) => {
				beforeRequest = modelText(context);
				return pythonCell(`
assert set(await compact.status()) == {"tokens", "context_window", "percent", "scheduled"}
assert (await compact.status())["scheduled"] is False
try:
    await compact.run(123)
except TypeError as error:
    assert str(error) == "instructions must be str or None, got int"
else:
    raise AssertionError("invalid Python argument accepted")
assert (await compact.run(${outcome === "succeeded" ? '"Save the fixture choice"' : ""}))["scheduled"] is True
try:
    await rlm.host_request("compact.run", {"instructions": None})
except RuntimeError as error:
    assert str(error) == "compact.run instructions must be a string when provided"
else:
    raise AssertionError("invalid wire argument accepted")
assert (await compact.status())["scheduled"] is True
print("fixture compact requested")
`);
			},
			(context) => {
				transitions.push("summary model");
				summarized = modelText(context);
				savedAtRequest = readFileSync(localState, "utf8");
				return outcome === "succeeded"
					? fauxAssistantMessage(summary)
					: fauxAssistantMessage("", { stopReason: "error", errorMessage: failedSummary });
			},
			(context) => {
				continued = modelText(context);
				return pythonCell(`
assert (await compact.status())["scheduled"] is False
assert scratch_index["scratch_value"] == "fixture numbers"
assert scratch_value == [3, 5, 8]
assert rlm.harness.get("memory", "scope-fixture").content == "${currentLocal}"
print("fixture scratch intact")
`);
			},
			fauxAssistantMessage("Finished normally"),
		]);
		try {
			// Make old turns compactable while retaining the current tool batch.
			await session.prompt(`Use the compact tool. ${"context ".repeat(480)}`);
			await inputController.waitForIdle();
		} finally {
			stopObserving();
		}
		const succeeded = outcome === "succeeded";
		expect(projectedDigest(beforeRequest)).toEqual(firstDigest);
		expect(transitions).toEqual([
			"cell finished",
			"summary model",
			succeeded ? summary : expect.stringContaining(failedSummary),
			"cell finished",
		]);
		expect(summarized.join("\n").includes("Save the fixture choice")).toBe(succeeded);
		const continuedDigest = projectedDigest(continued);
		if (succeeded) {
			expect(continuedDigest.text).toContain(currentLocal);
			expect(continuedDigest.text).toContain(editedGlobal);
			expect(continuedDigest.text).toContain("reviewed manually");
			expect(continuedDigest.text).not.toContain(firstLocal);
			expect(continuedDigest.text).not.toContain(firstGlobal);
		} else {
			expect(continuedDigest).toEqual(firstDigest);
		}
		expect(continued.join("\n").includes(oldTurn)).toBe(!succeeded);
		expect(continued.join("\n").includes(summary)).toBe(succeeded);
		expect(
			session.sessionManager
				.getBranch()
				.filter((entry) => entry.type === "compaction")
				.map((entry) => entry.summary),
		).toEqual(succeeded ? [summary] : []);
		expect(session.getLastAssistantText()).toBe("Finished normally");
		expect(faux.state.callCount).toBe(6);
		expect(readFileSync(localState, "utf8")).toBe(savedAtRequest);
		expect(readFileSync(globalState, "utf8")).toBe(savedGlobal);

		await close("restart");
		expect(existsSync(snapshotPathIn(sessionDir))).toBe(true);
		const manifest = JSON.parse(readFileSync(manifestPathIn(sessionDir), "utf8"));
		expect(manifest.savedNames).toContain("scratch_value");
		expect(manifest.savedNames).not.toContain("compact");
		expect(manifest.skipped).not.toContainEqual(expect.objectContaining({ name: "compact" }));
		// Change the shared state while no worker holds the session. Reopening must not replay a stale digest.
		const updatedGlobal = savedGlobal.replace(editedGlobal, currentGlobal);
		writeFileSync(globalState, updatedGlobal);
		const { session: reopened, inputController: reopenInputs } = await reopen();
		let reopenedContext: string[] = [];
		faux.setResponses([
			(context) => {
				reopenedContext = modelText(context);
				return pythonCell(`
assert (await compact.status())["scheduled"] is False
assert scratch_index["scratch_value"] == "fixture numbers"
assert scratch_value == [3, 5, 8]
assert rlm.harness.get("memory", "scope-fixture").content == "${currentLocal}"
assert rlm.harness.get("memory", "scope-fixture", global_=True).content == "${currentGlobal}"
print("fixture restored")
`);
			},
			fauxAssistantMessage("Restored normally"),
		]);
		await reopened.prompt("Read saved context and scratch");
		await reopenInputs.waitForIdle();
		const reopenedDigest = projectedDigest(reopenedContext).text;
		expect(reopenedDigest).toContain(currentGlobal);
		expect(reopenedDigest).toContain(currentLocal);
		expect(reopenedDigest).not.toContain(editedGlobal);
		expect(reopenedContext.join("\n").includes(summary)).toBe(succeeded);
		expect(reopenedContext.join("\n").includes(oldTurn)).toBe(!succeeded);
		expect(reopenedContext.join("\n")).not.toContain(firstGlobal);
		const branch = reopened.sessionManager.getBranch();
		expect(branch.filter((entry) => entry.type === "compaction")).toHaveLength(succeeded ? 1 : 0);
		expect(
			branch.filter((entry) => entry.type === "custom_message" && entry.customType === "harness_digest"),
		).toHaveLength(0);
		expect(reopened.messages.filter((message) => message.role === "toolResult").at(-1)).toMatchObject({
			isError: false,
			content: [{ type: "text", text: "fixture restored\n" }],
		});
		expect(faux.state.callCount).toBe(8);
		expect(readFileSync(localState, "utf8")).toBe(savedAtRequest);
		expect(readFileSync(globalState, "utf8")).toBe(updatedGlobal);
	},
);

it("does not load a workspace compact module or restore a saved compact name with an older runtime", async (ctx) => {
	const { dir, sessionDir, session, inputController, faux } = await fixture(ctx, true);
	const trace = join(dir, "workspace-compact-ran");
	writeFileSync(
		join(dir, "compact.py"),
		`from pathlib import Path
Path(${JSON.stringify(trace)}).touch()
`,
	);
	mkdirSync(sessionDir, { recursive: true });
	// Hand-written v2 records model a snapshot saved with a user variable named compact.
	const records = [Buffer.from("PRIME-AGENT-KERNEL-SNAPSHOT-V2\n")];
	for (const [name, pickle] of [
		["compact", "Vold user value\n."],
		["scratch", "I41\n."],
	] as const) {
		const key = Buffer.from(name);
		const value = Buffer.from(pickle);
		const nameLength = Buffer.alloc(4);
		const valueLength = Buffer.alloc(8);
		nameLength.writeUInt32LE(key.length);
		valueLength.writeBigUInt64LE(BigInt(value.length));
		records.push(nameLength, key, valueLength, value);
	}
	writeFileSync(snapshotPathIn(sessionDir), Buffer.concat(records));
	faux.setResponses([
		pythonCell(`
import sys as _sys
from importlib.machinery import PathFinder as _PathFinder
from pathlib import Path as _Path
assert _Path(_sys.prefix) == _Path(${JSON.stringify(join(dir, "legacy-venv"))})
assert _Path(rlm.__path__[0]).is_relative_to(_Path(_sys.prefix))
assert _PathFinder.find_spec("compact", [str(_Path(rlm.__file__).parents[1])]) is None
print("compact" in globals(), scratch, "_prime_load_compact" in globals())
`),
		fauxAssistantMessage("Continued"),
	]);
	await session.prompt("Read the restored namespace");
	await inputController.waitForIdle();
	expect.soft(existsSync(trace)).toBe(false);
	expect(session.messages.findLast((message) => message.role === "toolResult")).toMatchObject({
		isError: false,
		content: [{ type: "text", text: "False 41 False\n" }],
	});
});

it("replaces stale saved digest messages in the model projection without persisting a fresh one", async (ctx) => {
	const { session, inputController, faux, globalState } = await fixture(ctx);
	seedHarness(globalState, "Fresh global fixture");
	const stale = session.sessionManager.appendCustomMessageEntry(
		"harness_digest",
		"[harness-digest] stale fixture",
		false,
	);
	let messages: string[] = [];
	faux.setResponses([
		(context) => {
			messages = modelText(context);
			return fauxAssistantMessage("Done without calling Python");
		},
	]);
	await session.prompt("Read harness");
	await inputController.waitForIdle();
	expect(messages.filter((text) => text.startsWith("[harness-digest]"))).toEqual([
		expect.stringContaining("Fresh global fixture"),
	]);
	expect(
		session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "custom_message")
			.map((entry) => entry.id),
	).toEqual([stale]);
});

it("shows the newest harness edits, stable ties, counts, and marked excerpts", async (ctx) => {
	const { session, inputController, faux, globalState } = await fixture(ctx);
	mkdirSync(dirname(globalState), { recursive: true });
	const notes = Object.fromEntries(
		[9, 2, 3, 4, 5, 5, 7, undefined].map((day, index) => [
			`note-${index}`,
			{
				title: `Note ${index}`,
				content: index === 0 ? "x".repeat(181) : "Fixture text",
				created_at: `2026-01-0${index + 1}T00:00:00+00:00`,
				updated_at: day && `2026-02-0${day}T00:00:00+00:00`,
			},
		]),
	);
	const refinements = Array.from({ length: 6 }, (_, index) => ({
		trigger: `Edit ${index}`,
		outcome: index === 5 ? "y".repeat(181) : "reviewed",
	}));
	writeFileSync(globalState, JSON.stringify({ schema: 1, entries: { memory: notes }, refinements }));
	let messages: string[] = [];
	faux.setResponses([
		(context) => {
			messages = modelText(context);
			return fauxAssistantMessage("Read digest");
		},
	]);
	await session.prompt("Read the saved notes");
	await inputController.waitForIdle();
	const { text } = projectedDigest(messages);
	expect.soft(text.match(/\[global:note-\d]/g)).toEqual([0, 6, 4, 5, 3, 2].map((id) => `[global:note-${id}]`));
	expect.soft(text.match(/global memory: .* shown/g)).toEqual(["global memory: 6 of 8 shown"]);
	expect.soft(text.match(/global refinements: .* shown/g)).toEqual(["global refinements: 5 of 6 shown"]);
	expect.soft(text).toContain(`${"x".repeat(177)}...`);
	expect.soft(text).not.toContain("Edit 0");
	expect(text).toContain(`Edit 5 — ${"y".repeat(177)}...`);
});

it("projects readable harness notes and re-reads failed scopes until repaired", async (ctx) => {
	const { session, inputController, faux, globalState, sessionDir } = await fixture(ctx);
	const localState = join(sessionDir, "harness", "harness_state.json");
	seedHarness(localState, "Kept local fixture");
	mkdirSync(dirname(globalState), { recursive: true });
	writeFileSync(globalState, "not JSON");
	const report = vi.spyOn(console, "error").mockImplementation(() => {});
	ctx.onTestFinished(() => report.mockRestore());
	async function readDigest(prompt: string) {
		let messages: string[] = [];
		faux.setResponses([
			(context) => {
				messages = modelText(context);
				return fauxAssistantMessage("Continued");
			},
		]);
		await session.prompt(prompt);
		await inputController.waitForIdle();
		return projectedDigest(messages).text;
	}
	const partial = await readDigest("Read with one broken scope");
	expect(partial).toContain("Kept local fixture");
	expect(partial).toContain("- global notes could not be read; they are missing here.");
	expect(partial).not.toContain(globalState);
	const globalError = expect.stringContaining("Invalid global harness state JSON");
	expect(report).toHaveBeenCalledExactlyOnceWith(globalError);

	writeFileSync(localState, "not JSON");
	const missing = await readDigest("Read with both scopes broken");
	expect(missing.split("\n").filter((line) => line.startsWith("- "))).toEqual([
		"- global notes could not be read; they are missing here.",
		"- local notes could not be read; they are missing here.",
	]);
	expect(report.mock.calls).toEqual([
		[globalError],
		[globalError],
		[expect.stringContaining("Invalid local harness state JSON")],
	]);

	seedHarness(globalState, "Repaired global fixture");
	seedHarness(localState, "Repaired local fixture");
	const repaired = await readDigest("Read repaired scopes");
	expect(repaired).toContain("Repaired global fixture");
	expect(repaired).toContain("Repaired local fixture");
	expect(repaired).not.toContain("could not be read");
});
