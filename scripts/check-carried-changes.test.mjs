import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PINNED_UPSTREAM_TAG } from "./fork-policy-base.mjs";

const checkScriptUrl = new URL("./check-carried-changes.mjs", import.meta.url);
const policyBaseUrl = new URL("./fork-policy-base.mjs", import.meta.url);

function git(root, ...args) {
	return execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=Carried Test",
			"-c",
			"user.email=carried@example.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

function runCheck(root, args = [], env = {}) {
	return spawnSync(process.execPath, [join(root, "scripts/check-carried-changes.mjs"), ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "",
			USER: process.env.USER ?? "",
			HOME: root,
			TMPDIR: tmpdir(),
			GITHUB_ACTIONS: "",
			...env,
		},
	});
}

async function installScripts(root, pinnedTagOverride) {
	await mkdir(join(root, "scripts"), { recursive: true });
	await copyFile(checkScriptUrl, join(root, "scripts/check-carried-changes.mjs"));
	let policyBaseSource = await readFile(policyBaseUrl, "utf8");
	if (pinnedTagOverride) {
		assert.ok(policyBaseSource.includes(PINNED_UPSTREAM_TAG), "expected PINNED_UPSTREAM_TAG literal");
		policyBaseSource = policyBaseSource.replace(PINNED_UPSTREAM_TAG, pinnedTagOverride);
	}
	await writeFile(join(root, "scripts/fork-policy-base.mjs"), policyBaseSource);
}

/**
 * Create a fixture with:
 * - upstreamU1: pi baseline containing owned files (core.ts, helper.ts, carried.ts, run.sh)
 * - next: fork branch containing upstreamU1, CARRIED-CHANGES.md, carried edits to
 *   carried.ts and helper.ts, and scripts pinned to upstreamU1.
 */
async function createRepoFixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-carried-changes-"));
	t.after(() => rm(root, { recursive: true, force: true }));

	await mkdir(join(root, "packages/core/src"), { recursive: true });
	await writeFile(join(root, "packages/core/src/core.ts"), "export const core = 1;\n");
	await writeFile(join(root, "packages/core/src/helper.ts"), "export const helper = 1;\n");
	await writeFile(join(root, "packages/core/src/carried.ts"), "export const carried = 1;\n");
	await writeFile(join(root, "packages/core/src/run.sh"), "#!/bin/sh\necho hi\n");

	git(root, "init", "--initial-branch=upstream");
	git(root, "add", ".");
	git(root, "commit", "-m", "Upstream baseline U1");
	const upstreamU1 = git(root, "rev-parse", "HEAD");

	git(root, "checkout", "-b", "next", upstreamU1);
	await installScripts(root, upstreamU1);
	await writeFile(join(root, "packages/core/src/carried.ts"), "export const carried = 2;\n");
	await writeFile(join(root, "packages/core/src/helper.ts"), "export const helper = 2;\n");
	await writeFile(
		join(root, "CARRIED-CHANGES.md"),
		[
			"# Carried changes",
			"",
			"## Existing carry",
			"",
			"- **Files:**",
			"  - `packages/core/src/carried.ts`",
			"  - `packages/core/src/helper.ts`",
			"- **Reason:** Fork carries a different value.",
			"- **Kind:** intentional difference",
			"- **Removal condition:** Drop when upstream matches.",
			"",
		].join("\n"),
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Fork next baseline");
	const nextBase = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/fork/next", nextBase);
	git(root, "update-ref", "refs/remotes/origin/next", nextBase);

	return { root, upstreamU1, nextBase };
}

test("warns with path and exits 0 when a PR changes an upstream pi file without an added or changed entry", async (t) => {
	const { root } = await createRepoFixture(t);
	git(root, "checkout", "-b", "pr/missing-entry");
	await writeFile(join(root, "packages/core/src/core.ts"), "export const core = 2;\n");
	// Also change carried.ts, which an unchanged entry already lists, to verify unchanged entries do not suppress warnings.
	await writeFile(join(root, "packages/core/src/carried.ts"), "export const carried = 3;\n");
	git(root, "add", "packages/core/src/core.ts", "packages/core/src/carried.ts");
	git(root, "commit", "-m", "Change upstream files without ledger update");

	const local = runCheck(root, ["--base", "origin/next"]);
	assert.equal(local.status, 0, local.stderr);
	assert.match(local.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
	assert.match(local.stdout, /WARNING:.*packages\/core\/src\/carried\.ts/);

	const actions = runCheck(root, ["--base", "origin/next"], { GITHUB_ACTIONS: "true" });
	assert.equal(actions.status, 0, actions.stderr);
	assert.match(actions.stdout, /::warning file=packages\/core\/src\/core\.ts,.*::.*packages\/core\/src\/core\.ts/);
	assert.match(actions.stdout, /::warning file=packages\/core\/src\/carried\.ts,.*::.*packages\/core\/src\/carried\.ts/);

	// Editing an unrelated entry or mentioning a path only in Reason must still warn for core.ts.
	await writeFile(
		join(root, "CARRIED-CHANGES.md"),
		[
			"# Carried changes",
			"",
			"## Existing carry",
			"",
			"- **Files:**",
			"  - `packages/core/src/carried.ts`",
			"  - `packages/core/src/helper.ts`",
			"- **Reason:** Mentions `packages/core/src/core.ts` in prose only.",
			"- **Kind:** intentional difference",
			"- **Removal condition:** Drop when upstream matches.",
			"",
		].join("\n"),
	);
	const proseOnly = runCheck(root, ["--base", "origin/next"]);
	assert.equal(proseOnly.status, 0, proseOnly.stderr);
	assert.match(proseOnly.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
	assert.doesNotMatch(proseOnly.stdout, /WARNING:.*packages\/core\/src\/carried\.ts/);
});

test("prints no warning when a PR adds, updates, or drops one of multiple entries listing the path", async (t) => {
	const { root } = await createRepoFixture(t);

	// Seed a second entry that also lists carried.ts on next.
	const initialLedger = await readFile(join(root, "CARRIED-CHANGES.md"), "utf8");
	await writeFile(
		join(root, "CARRIED-CHANGES.md"),
		[
			initialLedger,
			"## Second carry",
			"",
			"- **Files:** `packages/core/src/carried.ts`",
			"- **Reason:** Second independent carry.",
			"- **Kind:** intentional difference",
			"- **Removal condition:** Drop independently.",
			"",
		].join("\n"),
	);
	git(root, "add", "CARRIED-CHANGES.md");
	git(root, "commit", "-m", "Add second entry for carried.ts");
	const baseWithTwo = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/origin/next", baseWithTwo);

	// PR adds a new entry for core.ts and removes Second carry for carried.ts while Existing carry still lists carried.ts.
	git(root, "checkout", "-b", "pr/update-and-drop-one");
	await writeFile(join(root, "packages/core/src/core.ts"), "export const core = 2;\n");
	await writeFile(join(root, "packages/core/src/carried.ts"), "export const carried = 3;\n");
	await writeFile(
		join(root, "CARRIED-CHANGES.md"),
		[
			initialLedger,
			"## Core carry",
			"",
			"- **Files:** `packages/core/src/core.ts`",
			"- **Reason:** Adjust core constant.",
			"- **Kind:** intentional difference",
			"- **Removal condition:** Drop when upstream adopts it.",
			"",
		].join("\n"),
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Add core entry and remove second carried.ts entry");

	const covered = runCheck(root, ["--base", "origin/next"]);
	assert.equal(covered.status, 0, covered.stderr);
	assert.doesNotMatch(covered.stdout, /warning/i);
	assert.match(covered.stdout, /CARRIED-CHANGES\.md check passed/);

	// Removing the last remaining entry for carried.ts while carried.ts still differs from pi must warn.
	await writeFile(
		join(root, "CARRIED-CHANGES.md"),
		[
			"# Carried changes",
			"",
			"## Core carry",
			"",
			"- **Files:** `packages/core/src/core.ts`",
			"- **Reason:** Adjust core constant.",
			"- **Kind:** intentional difference",
			"- **Removal condition:** Drop when upstream adopts it.",
			"",
		].join("\n"),
	);
	const droppedLast = runCheck(root, ["--base", "origin/next"]);
	assert.equal(droppedLast.status, 0, droppedLast.stderr);
	assert.match(droppedLast.stdout, /WARNING:.*packages\/core\/src\/carried\.ts/);
	assert.doesNotMatch(droppedLast.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
});

test("prints no warning when a PR changes only fork-added files", async (t) => {
	const { root } = await createRepoFixture(t);
	git(root, "checkout", "-b", "pr/fork-only");
	await mkdir(join(root, "packages/prime/src"), { recursive: true });
	await writeFile(join(root, "packages/prime/src/fork-only.ts"), "export const forkOnly = true;\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "Add fork-only file");

	const result = runCheck(root, ["--base", "origin/next"]);
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stdout, /warning/i);
	assert.match(result.stdout, /CARRIED-CHANGES\.md check passed/);
});

test("prints no warning when a PR restores exact pi content and mode, but warns on mode-only drift", async (t) => {
	const { root } = await createRepoFixture(t);
	git(root, "checkout", "-b", "pr/restore-exact");

	// Restoring carried.ts to upstream U1's exact content and mode requires no ledger edit.
	await writeFile(join(root, "packages/core/src/carried.ts"), "export const carried = 1;\n");
	git(root, "add", "packages/core/src/carried.ts");
	git(root, "commit", "-m", "Restore carried.ts to pi content");

	const restored = runCheck(root, ["--base", "origin/next"]);
	assert.equal(restored.status, 0, restored.stderr);
	assert.doesNotMatch(restored.stdout, /warning/i);

	// Changing only the file mode of run.sh (same content, 0755 instead of 0644) must still warn.
	await chmod(join(root, "packages/core/src/run.sh"), 0o755);
	git(root, "add", "packages/core/src/run.sh");
	git(root, "commit", "-m", "Change mode only on upstream file");

	const modeDrift = runCheck(root, ["--base", "origin/next"]);
	assert.equal(modeDrift.status, 0, modeDrift.stderr);
	assert.match(modeDrift.stdout, /WARNING:.*packages\/core\/src\/run\.sh/);
});

test("warns under the old path when a PR deletes or renames an upstream pi file without an entry", async (t) => {
	const { root } = await createRepoFixture(t);
	git(root, "checkout", "-b", "pr/delete-and-rename");
	git(root, "rm", "packages/core/src/core.ts");
	git(root, "mv", "packages/core/src/helper.ts", "packages/core/src/helper-renamed.ts");
	git(root, "commit", "-m", "Delete and rename upstream files");

	const missing = runCheck(root, ["--base", "origin/next"]);
	assert.equal(missing.status, 0, missing.stderr);
	assert.match(missing.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
	assert.match(missing.stdout, /WARNING:.*packages\/core\/src\/helper\.ts/);
	assert.doesNotMatch(missing.stdout, /helper-renamed\.ts/);

	const baseLedger = await readFile(join(root, "CARRIED-CHANGES.md"), "utf8");
	await writeFile(
		join(root, "CARRIED-CHANGES.md"),
		[
			baseLedger,
			"## Removed upstream files",
			"",
			"- **Files:**",
			"  - `packages/core/src/core.ts` (removed)",
			"  - `packages/core/src/helper.ts` (renamed)",
			"- **Reason:** Intentional removal.",
			"- **Kind:** intentional difference",
			"- **Removal condition:** Restore on next release.",
			"",
		].join("\n"),
	);
	const documented = runCheck(root, ["--base", "origin/next"]);
	assert.equal(documented.status, 0, documented.stderr);
	assert.doesNotMatch(documented.stdout, /warning/i);
});

test("skips when PINNED_UPSTREAM_TAG is bumped (including test merge after next moved), but warns on a branch cut from the pinned commit", async (t) => {
	const { root, upstreamU1, nextBase } = await createRepoFixture(t);

	// Advance upstream from U1 to U2.
	git(root, "checkout", "-b", "upstream-v2", upstreamU1);
	await writeFile(join(root, "packages/core/src/core.ts"), "export const core = 99;\n");
	await writeFile(join(root, "packages/core/src/run.sh"), "#!/bin/sh\necho u2\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "Upstream release U2");
	const upstreamU2 = git(root, "rev-parse", "HEAD");

	// Pinned integration PR merges U2 and bumps PINNED_UPSTREAM_TAG to U2.
	git(root, "checkout", "-b", "pr/integrate-u2", nextBase);
	git(root, "merge", "--no-ff", "--no-commit", upstreamU2);
	await installScripts(root, upstreamU2);
	git(root, "add", "scripts/fork-policy-base.mjs", "scripts/check-carried-changes.mjs");
	git(root, "commit", "-m", "Integrate U2 and bump pin");
	const integrationHead = git(root, "rev-parse", "HEAD");

	const direct = runCheck(root, ["--base", "origin/next"]);
	assert.equal(direct.status, 0, direct.stderr);
	assert.match(direct.stdout, /Skipping CARRIED-CHANGES\.md check:.*upstream integration PR/i);
	assert.doesNotMatch(direct.stdout, /WARNING:/);

	// Also skip when checked as a GitHub PR test merge after next moved ahead.
	git(root, "checkout", "next");
	await writeFile(join(root, "packages/prime-note.txt"), "later next commit\n");
	git(root, "add", "packages/prime-note.txt");
	git(root, "commit", "-m", "Later commit on next");
	const movedNext = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/origin/next", movedNext);

	git(root, "checkout", "--detach", movedNext);
	git(root, "merge", "--no-ff", "-m", "Merge integration PR into next", integrationHead);
	const ghTestMerge = runCheck(root, ["--base", "origin/next"]);
	assert.equal(ghTestMerge.status, 0, ghTestMerge.stderr);
	assert.match(ghTestMerge.stdout, /Skipping CARRIED-CHANGES\.md check:.*upstream integration PR/i);
	assert.doesNotMatch(ghTestMerge.stdout, /WARNING:/);

	// A PR branch cut directly from the pinned pi commit (e.g. an upstream-ready fix) must NOT skip.
	git(root, "checkout", "-b", "pr/from-pinned-commit", upstreamU1);
	await writeFile(join(root, "packages/core/src/core.ts"), "export const core = 50;\n");
	git(root, "add", "packages/core/src/core.ts");
	git(root, "commit", "-m", "Fix cut from pinned pi commit");
	const pinnedCutHead = git(root, "rev-parse", "HEAD");

	git(root, "checkout", "--detach", movedNext);
	git(root, "merge", "--no-ff", "-m", "Merge pinned-cut PR into next", pinnedCutHead);
	const pinnedCutMerge = runCheck(root, ["--base", "origin/next"]);
	assert.equal(pinnedCutMerge.status, 0, pinnedCutMerge.stderr);
	assert.doesNotMatch(pinnedCutMerge.stdout, /Skipping/);
	assert.match(pinnedCutMerge.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
});

test("checks ordinary PR shapes (behind next, GitHub test merge, merged next into PR) without false skips or blaming next", async (t) => {
	const { root, nextBase } = await createRepoFixture(t);

	// PR branches from nextBase (where helper.ts already differs from pi U1) and edits core.ts only.
	git(root, "checkout", "-b", "pr/ordinary", nextBase);
	await writeFile(join(root, "packages/core/src/core.ts"), "export const core = 10;\n");
	git(root, "add", "packages/core/src/core.ts");
	git(root, "commit", "-m", "PR edits core.ts");
	const prHead = git(root, "rev-parse", "HEAD");

	// Meanwhile next advances and edits helper.ts again (2 -> 3); both values differ from pi U1 (1).
	git(root, "checkout", "next");
	await writeFile(join(root, "packages/core/src/helper.ts"), "export const helper = 3;\n");
	git(root, "add", "packages/core/src/helper.ts");
	git(root, "commit", "-m", "Later next commit edits helper.ts");
	const movedNext = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/origin/next", movedNext);
	git(root, "update-ref", "refs/remotes/fork/next", movedNext);

	// Shape 1: PR branch behind next (local run). Must compare against merge-base, not tip of next.
	git(root, "checkout", "pr/ordinary");
	const behindNext = runCheck(root, ["--base", "origin/next"]);
	assert.equal(behindNext.status, 0, behindNext.stderr);
	assert.match(behindNext.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
	assert.doesNotMatch(behindNext.stdout, /packages\/core\/src\/helper\.ts/);
	assert.doesNotMatch(behindNext.stdout, /Skipping/);

	// Shape 2: GitHub PR test merge checkout (parents: [origin/next, prHead]).
	git(root, "checkout", "--detach", movedNext);
	git(root, "merge", "--no-ff", "-m", "Merge pr/ordinary into next", prHead);
	const ghMerge = runCheck(root, ["--base", "origin/next"]);
	assert.equal(ghMerge.status, 0, ghMerge.stderr);
	assert.match(ghMerge.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
	assert.doesNotMatch(ghMerge.stdout, /packages\/core\/src\/helper\.ts/);
	assert.doesNotMatch(ghMerge.stdout, /Skipping/);

	// Shape 3: PR merged next into itself.
	git(root, "checkout", "pr/ordinary");
	git(root, "merge", "--no-ff", "-m", "Merge next into pr/ordinary", movedNext);
	const mergedNextIntoPr = runCheck(root, ["--base", "origin/next"]);
	assert.equal(mergedNextIntoPr.status, 0, mergedNextIntoPr.stderr);
	assert.match(mergedNextIntoPr.stdout, /WARNING:.*packages\/core\/src\/core\.ts/);
	assert.doesNotMatch(mergedNextIntoPr.stdout, /packages\/core\/src\/helper\.ts/);
	assert.doesNotMatch(mergedNextIntoPr.stdout, /Skipping/);
});

test("exits nonzero with a clear message on invalid arguments or missing base", async (t) => {
	const { root } = await createRepoFixture(t);

	const missingOption = runCheck(root, []);
	assert.notEqual(missingOption.status, 0);
	assert.match(missingOption.stderr, /--base <ref> is required/i);

	const badArg = runCheck(root, ["--unknown-flag"]);
	assert.notEqual(badArg.status, 0);
	assert.match(badArg.stderr, /Unknown option/i);

	const missingValue = runCheck(root, ["--base"]);
	assert.notEqual(missingValue.status, 0);
	assert.match(missingValue.stderr, /--base requires/i);

	const missingBase = runCheck(root, ["--base", "refs/does/not/exist"]);
	assert.notEqual(missingBase.status, 0);
	assert.match(missingBase.stderr, /base/i);
});
