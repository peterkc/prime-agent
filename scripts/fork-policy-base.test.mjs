import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PINNED_UPSTREAM_TAG, resolvePolicyBase } from "./fork-policy-base.mjs";

const checkTestPolicyUrl = new URL("./check-test-policy.mjs", import.meta.url);
const forkPrCheckUrl = new URL("./fork-pr-check.mjs", import.meta.url);
const policyBaseUrl = new URL("./fork-policy-base.mjs", import.meta.url);

function git(root, ...args) {
	return execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=Policy Fixture",
			"-c",
			"user.email=policy@example.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

function runScript(root, scriptRelPath, args = [], env = {}) {
	return spawnSync(process.execPath, [join(root, scriptRelPath), ...args], {
		cwd: root,
		encoding: "utf8",
		env: {
			PATH: process.env.PATH ?? "",
			USER: process.env.USER ?? "",
			HOME: root,
			TMPDIR: tmpdir(),
			TEST_POLICY_BASE: "",
			GITHUB_BASE_REF: "",
			...env,
		},
	});
}

async function installScripts(root, pinnedTagOverride) {
	await mkdir(join(root, "scripts"), { recursive: true });
	await copyFile(checkTestPolicyUrl, join(root, "scripts/check-test-policy.mjs"));
	await copyFile(forkPrCheckUrl, join(root, "scripts/fork-pr-check.mjs"));
	let selectorSource = await readFile(policyBaseUrl, "utf8");
	if (pinnedTagOverride) {
		assert.ok(selectorSource.includes(PINNED_UPSTREAM_TAG), "expected PINNED_UPSTREAM_TAG literal");
		selectorSource = selectorSource.replace(PINNED_UPSTREAM_TAG, pinnedTagOverride);
	}
	await writeFile(join(root, "scripts/fork-policy-base.mjs"), selectorSource);
}

/**
 * Build a minimal two-branch repository mirroring pi v1.7.0 -> fork old-next and
 * pi v1.7.0 -> upstream v1.9.0 (with an upstream-only timer test that violates
 * fork test policy if compared against old-next).
 */
async function createMoveFixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-policy-base-"));
	t.after(() => rm(root, { recursive: true, force: true }));

	await mkdir(join(root, "packages/example/src"), { recursive: true });
	await mkdir(join(root, "packages/example/test"), { recursive: true });
	await writeFile(
		join(root, "packages/example/package.json"),
		JSON.stringify({ name: "example", private: true, type: "module", scripts: { test: "node --test" } }, null, 2),
	);
	await writeFile(join(root, "packages/example/src/core.mjs"), "export const value = 1;\n");
	await writeFile(
		join(root, "packages/example/test/base.test.mjs"),
		'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("base", () => assert.equal(1, 1));\n',
	);

	git(root, "init", "--initial-branch=upstream-base");
	git(root, "add", ".");
	git(root, "commit", "-m", "v1.7.0 base");
	const baseTag = git(root, "rev-parse", "HEAD");

	// Upstream v1.9.0 side: adds a timer-using upstream test and touches upstream source.
	git(root, "checkout", "-b", "upstream-v190");
	await writeFile(join(root, "packages/example/src/core.mjs"), "export const value = 2;\n");
	await writeFile(
		join(root, "packages/example/test/upstream-timer.test.mjs"),
		[
			'import test from "node:test";',
			'test("upstream timer", () => {',
			"  const handle = setTimeout(() => {}, 1);",
			"  clearTimeout(handle);",
			"});",
			"",
		].join("\n"),
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Upstream v1.9.0 with timer test");
	const upstreamTag = git(root, "rev-parse", "HEAD");

	// Fork old-next side: adds clean fork source + clean fork test + policy scripts (pinned to synthetic upstreamTag).
	git(root, "checkout", "-b", "next", baseTag);
	await installScripts(root, upstreamTag);
	await writeFile(join(root, "packages/example/src/fork-feature.mjs"), "export const forkValue = 42;\n");
	await writeFile(
		join(root, "packages/example/test/fork-feature.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { forkValue } from "../src/fork-feature.mjs";',
			'test("fork feature", () => assert.equal(forkValue, 42));',
			"",
		].join("\n"),
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Fork old-next");
	const oldNext = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/fork/next", oldNext);
	git(root, "update-ref", "refs/remotes/origin/next", oldNext);

	return { root, baseTag, upstreamTag, oldNext };
}

test("pending two-parent integration merge (pre-commit hook) checks fork changes against pinned tag and rejects bad fork test", async (t) => {
	const { root, upstreamTag } = await createMoveFixture(t);
	git(root, "checkout", "-b", "s19/merge-next");
	git(root, "merge", "--no-ff", "--no-commit", upstreamTag);

	const policyResult = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(policyResult.status, 0, policyResult.stderr);
	assert.match(policyResult.stdout, new RegExp(`Test policy check passed against ${upstreamTag}`));

	const prResult = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(prResult.status, 0, prResult.stderr);
	assert.match(prResult.stdout, new RegExp(`Base ${upstreamTag.slice(0, 9)}`));
	assert.doesNotMatch(prResult.stdout, /upstream-timer\.test\.mjs/);

	// Deliberately add a non-compliant new fork test while the merge is in progress.
	await writeFile(
		join(root, "packages/example/test/bad-fork.test.mjs"),
		'import test from "node:test";\ntest("bad fork timer", () => { setTimeout(() => {}, 1); });\n',
	);
	const badPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(badPolicy.status, 1, "non-compliant fork test must fail policy");
	assert.match(badPolicy.stderr, /packages\/example\/test\/bad-fork\.test\.mjs:2 \[wall-clock-timer\]/);
	assert.doesNotMatch(badPolicy.stderr, /upstream-timer\.test\.mjs/);

	const badPr = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(badPr.status, 0, badPr.stderr);
	assert.match(badPr.stdout, new RegExp(`Base ${upstreamTag.slice(0, 9)}`));
	const cleanTestLines = Number(prResult.stdout.match(/Test lines\s+\+(\d+)/)?.[1]);
	const badTestLines = Number(badPr.stdout.match(/Test lines\s+\+(\d+)/)?.[1]);
	assert.equal(badTestLines, cleanTestLines + 2, "new non-compliant fork test lines must be counted");
});

test("committed integration merge, GitHub PR merge checkout, post-merge push, and later ordinary PR behave as specified", async (t) => {
	const { root, upstreamTag, oldNext } = await createMoveFixture(t);
	git(root, "checkout", "-b", "s19/merge-next");
	git(root, "merge", "--no-ff", "-m", "Merge pi v1.9.0", upstreamTag);

	// Clean follow-up commit on task branch touching fork test and source.
	await writeFile(
		join(root, "packages/example/src/fork-feature.mjs"),
		"export const forkValue = 42;\nexport const extra = 7;\n",
	);
	await writeFile(
		join(root, "packages/example/test/fork-feature.test.mjs"),
		[
			'import test from "node:test";',
			'import assert from "node:assert/strict";',
			'import { extra, forkValue } from "../src/fork-feature.mjs";',
			'test("fork feature", () => assert.equal(forkValue + extra, 49));',
			"",
		].join("\n"),
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Follow-up fork edit");
	const prHead = git(root, "rev-parse", "HEAD");

	// 1. Committed task branch: both policy check and seeded fork-pr-check run against pinned tag.
	const policyBranch = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(policyBranch.status, 0, policyBranch.stderr);
	assert.match(policyBranch.stdout, new RegExp(`against ${upstreamTag}`));

	const prBranch = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next"]);
	assert.equal(prBranch.status, 0, prBranch.stderr);
	assert.match(prBranch.stdout, new RegExp(`Base ${upstreamTag.slice(0, 9)}`));
	assert.match(prBranch.stdout, /packages\/example, seed 17: test\/fork-feature\.test\.mjs/);
	assert.match(prBranch.stdout, /packages\/example, seed 43: test\/fork-feature\.test\.mjs/);
	assert.match(prBranch.stdout, /packages\/example, seed 101: test\/fork-feature\.test\.mjs/);
	assert.doesNotMatch(prBranch.stdout, /upstream-timer\.test\.mjs/);

	// 2. Deliberately non-compliant fork test on committed branch must fail and be counted.
	await writeFile(
		join(root, "packages/example/test/fork-bad.test.mjs"),
		'import test from "node:test";\ntest.skip("forbidden skip", () => {});\n',
	);
	const badPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(badPolicy.status, 1);
	assert.match(badPolicy.stderr, /fork-bad\.test\.mjs:2 \[conditional-or-disabled-test\]/);
	await rm(join(root, "packages/example/test/fork-bad.test.mjs"));

	// 3. GitHub PR merge checkout (refs/pull/N/merge) and post-merge next push (BEFORE = oldNext).
	git(root, "checkout", "-b", "landed-next", oldNext);
	git(root, "merge", "--no-ff", "-m", "Merge PR #999 into next", prHead);
	const landedMerge = git(root, "rev-parse", "HEAD");

	const ghPrPolicy = runScript(root, "scripts/check-test-policy.mjs", [], { GITHUB_BASE_REF: "next" });
	assert.equal(ghPrPolicy.status, 0, ghPrPolicy.stderr);
	assert.match(ghPrPolicy.stdout, new RegExp(`against ${upstreamTag}`));

	const ghPrCheck = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "origin/next", "--no-run"]);
	assert.equal(ghPrCheck.status, 0, ghPrCheck.stderr);
	assert.match(ghPrCheck.stdout, new RegExp(`Base ${upstreamTag.slice(0, 9)}`));

	const pushPolicy = runScript(root, "scripts/check-test-policy.mjs", [], { TEST_POLICY_BASE: oldNext });
	assert.equal(pushPolicy.status, 0, pushPolicy.stderr);
	assert.match(pushPolicy.stdout, new RegExp(`against ${upstreamTag}`));

	const pushPrCheck = runScript(root, "scripts/fork-pr-check.mjs", ["--base", oldNext, "--no-run"]);
	assert.equal(pushPrCheck.status, 0, pushPrCheck.stderr);
	assert.match(pushPrCheck.stdout, new RegExp(`Base ${upstreamTag.slice(0, 9)}`));

	// 4. Later ordinary PR after tag is already an ancestor of next must use ordinary landedMerge base.
	git(root, "update-ref", "refs/remotes/fork/next", landedMerge);
	git(root, "update-ref", "refs/remotes/origin/next", landedMerge);
	git(root, "checkout", "-b", "later-feature", landedMerge);
	await writeFile(join(root, "packages/example/src/later.mjs"), "export const later = 1;\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "Later ordinary change");

	const laterPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(laterPolicy.status, 0, laterPolicy.stderr);
	assert.match(laterPolicy.stdout, new RegExp(`against ${landedMerge}`));

	const laterPrCheck = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(laterPrCheck.status, 0, laterPrCheck.stderr);
	assert.match(laterPrCheck.stdout, new RegExp(`Base ${landedMerge.slice(0, 9)}`));
	assert.match(laterPrCheck.stdout, /Source lines \+1 -0/);
	assert.match(laterPrCheck.stdout, /Test lines\s+\+0 -0/);
});

test("ordinary non-merge PR and unrelated merge keep ordinary comparison base unchanged", async (t) => {
	const { root, oldNext } = await createMoveFixture(t);
	// Install unmodified production selector (pinned to real v1.9.0 SHA) to verify ordinary repos behave identically.
	await installScripts(root);
	git(root, "add", "scripts");
	git(root, "commit", "-m", "Use unmodified production selector");
	const ordinaryNext = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/fork/next", ordinaryNext);

	// Normal non-merge PR.
	git(root, "checkout", "-b", "normal-pr", ordinaryNext);
	await writeFile(join(root, "packages/example/src/normal.mjs"), "export const n = 1;\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "Normal PR commit");

	const normalPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(normalPolicy.status, 0, normalPolicy.stderr);
	assert.match(normalPolicy.stdout, new RegExp(`against ${ordinaryNext}`));

	const normalPr = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(normalPr.status, 0, normalPr.stderr);
	assert.match(normalPr.stdout, new RegExp(`Base ${ordinaryNext.slice(0, 9)}`));
	assert.match(normalPr.stdout, /Source lines \+1 -0/);

	// Unrelated merge bringing in a timer test must NOT bypass policy.
	git(root, "checkout", "-b", "other-branch", oldNext);
	await writeFile(
		join(root, "packages/example/test/unrelated-timer.test.mjs"),
		'import test from "node:test";\ntest("unrelated timer", () => { setTimeout(() => {}, 1); });\n',
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Unrelated branch with timer");
	const otherTip = git(root, "rev-parse", "HEAD");

	git(root, "checkout", "normal-pr");
	git(root, "merge", "--no-ff", "-m", "Merge unrelated branch", otherTip);

	const unrelatedPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(unrelatedPolicy.status, 1, "unrelated merge timer test must fail policy");
	assert.match(unrelatedPolicy.stderr, /unrelated-timer\.test\.mjs:2 \[wall-clock-timer\]/);

	const unrelatedPr = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(unrelatedPr.status, 0, unrelatedPr.stderr);
	assert.match(unrelatedPr.stdout, new RegExp(`Base ${ordinaryNext.slice(0, 9)}`));
});

test("ordinary non-merge PR and unrelated merge with fetched pinned tag commit present keep ordinary base unchanged", async (t) => {
	const { root, upstreamTag, oldNext } = await createMoveFixture(t);
	// Pinned tag commit exists in the object store, is not in oldNext, and is not merged into HEAD.
	assert.equal(resolvePolicyBase(root, oldNext, upstreamTag), oldNext);

	// 1. Normal non-merge PR on top of oldNext.
	git(root, "checkout", "-b", "normal-pr-with-tag-present", oldNext);
	await writeFile(join(root, "packages/example/src/normal-present.mjs"), "export const p = 1;\n");
	git(root, "add", ".");
	git(root, "commit", "-m", "Normal PR with tag fetched");
	assert.equal(resolvePolicyBase(root, oldNext, upstreamTag), oldNext);

	const normalPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(normalPolicy.status, 0, normalPolicy.stderr);
	assert.match(normalPolicy.stdout, new RegExp(`Test policy check passed against ${oldNext}\\.`));

	const normalPr = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(normalPr.status, 0, normalPr.stderr);
	assert.match(normalPr.stdout, new RegExp(`Base ${oldNext.slice(0, 9)}`));
	assert.match(normalPr.stdout, /Source lines \+1 -0/);
	assert.match(normalPr.stdout, /Test lines\s+\+0 -0/);

	// 2. Unrelated merge bringing in a timer test while pinned tag exists in the repo.
	git(root, "checkout", "-b", "unrelated-branch-with-tag-present", oldNext);
	await writeFile(
		join(root, "packages/example/test/unrelated-present.test.mjs"),
		'import test from "node:test";\ntest("unrelated timer", () => { setTimeout(() => {}, 1); });\n',
	);
	git(root, "add", ".");
	git(root, "commit", "-m", "Unrelated branch with timer");
	const unrelatedTip = git(root, "rev-parse", "HEAD");

	git(root, "checkout", "normal-pr-with-tag-present");
	git(root, "merge", "--no-ff", "-m", "Merge unrelated branch", unrelatedTip);
	assert.equal(resolvePolicyBase(root, oldNext, upstreamTag), oldNext);

	const unrelatedPolicy = runScript(root, "scripts/check-test-policy.mjs");
	assert.equal(unrelatedPolicy.status, 1, "unrelated merge timer test must still fail policy");
	assert.match(unrelatedPolicy.stderr, /unrelated-present\.test\.mjs:2 \[wall-clock-timer\]/);

	const unrelatedPr = runScript(root, "scripts/fork-pr-check.mjs", ["--base", "fork/next", "--no-run"]);
	assert.equal(unrelatedPr.status, 0, unrelatedPr.stderr);
	assert.match(unrelatedPr.stdout, new RegExp(`Base ${oldNext.slice(0, 9)}`));
	assert.match(unrelatedPr.stdout, /Test lines\s+\+2 -0/);
});

test("ambiguous, reversed, octopus, diverged, fast-forwarded, and corrupt histories fail visibly", async (t) => {
	// 1. Reversed parents: tag is first parent, oldNext is second parent.
	{
		const { root, upstreamTag, oldNext } = await createMoveFixture(t);
		git(root, "checkout", "-b", "reversed", upstreamTag);
		git(root, "merge", "--no-ff", "-m", "Reversed merge", oldNext);
		assert.throws(
			() => resolvePolicyBase(root, oldNext, upstreamTag),
			/must be the second parent, not the first/,
		);
		const cli = runScript(root, "scripts/check-test-policy.mjs", [], { TEST_POLICY_BASE: oldNext });
		assert.equal(cli.status, 1);
		assert.match(cli.stderr, /must be the second parent/);
	}

	// 2. Octopus merge (3 parents including pinned tag).
	{
		const { root, baseTag, upstreamTag, oldNext } = await createMoveFixture(t);
		git(root, "checkout", "-b", "third-branch", baseTag);
		await writeFile(join(root, "packages/example/src/third.mjs"), "export const third = 3;\n");
		git(root, "add", ".");
		git(root, "commit", "-m", "Third branch");
		const thirdTip = git(root, "rev-parse", "HEAD");

		git(root, "checkout", "-b", "octopus", oldNext);
		git(root, "merge", "--no-ff", "-m", "Octopus merge", upstreamTag, thirdTip);
		assert.throws(() => resolvePolicyBase(root, oldNext, upstreamTag), /expected 2 parents, found 3/);
	}

	// 3. Ordinary base is NOT in the integration merge's first-parent history (base moved ahead of old-next).
	{
		const { root, upstreamTag, oldNext } = await createMoveFixture(t);
		git(root, "checkout", "-b", "s19/merge-next", oldNext);
		git(root, "merge", "--no-ff", "-m", "Merge v1.9.0", upstreamTag);
		const prHead = git(root, "rev-parse", "HEAD");

		git(root, "checkout", "-b", "moved-next", oldNext);
		await writeFile(join(root, "packages/example/src/other.mjs"), "export const other = 9;\n");
		git(root, "add", ".");
		git(root, "commit", "-m", "Next advanced");
		const movedNext = git(root, "rev-parse", "HEAD");
		git(root, "merge", "--no-ff", "-m", "Merge stale PR into moved next", prHead);

		assert.throws(
			() => resolvePolicyBase(root, movedNext, upstreamTag),
			/not in the merge first-parent history/,
		);
	}

	// 4. Tag reachable from HEAD without direct integration merge after ordinaryBase (diverged unrelated ordinary base).
	{
		const { root, baseTag, upstreamTag } = await createMoveFixture(t);
		git(root, "checkout", "-b", "diverged-base", baseTag);
		await writeFile(join(root, "packages/example/src/diverged.mjs"), "export const d = 1;\n");
		git(root, "add", ".");
		git(root, "commit", "-m", "Diverged base");
		const divergedBase = git(root, "rev-parse", "HEAD");

		git(root, "checkout", upstreamTag);
		assert.throws(
			() => resolvePolicyBase(root, divergedBase, upstreamTag),
			/without a direct integration merge/,
		);
	}

	// 5. Multiple merges referencing pinned tag (committed + pending MERGE_HEAD).
	{
		const { root, upstreamTag, oldNext } = await createMoveFixture(t);
		git(root, "checkout", "-b", "double-merge", oldNext);
		git(root, "merge", "--no-ff", "-m", "First integration merge", upstreamTag);
		const mergeHeadPath = join(root, git(root, "rev-parse", "--git-path", "MERGE_HEAD"));
		await writeFile(mergeHeadPath, `${upstreamTag}\n`);
		assert.throws(() => resolvePolicyBase(root, oldNext, upstreamTag), /found 2 merges referencing pinned tag/);
	}

	// 6. Corrupt MERGE_HEAD fails visibly.
	{
		const { root, upstreamTag, oldNext } = await createMoveFixture(t);
		const mergeHeadPath = join(root, git(root, "rev-parse", "--git-path", "MERGE_HEAD"));
		await writeFile(mergeHeadPath, "not-a-sha\n");
		assert.throws(() => resolvePolicyBase(root, oldNext, upstreamTag), /invalid revision/);
	}

	// 7. Missing / unresolvable ordinary base fails visibly.
	{
		const { root, upstreamTag } = await createMoveFixture(t);
		assert.throws(
			() => resolvePolicyBase(root, "0000000000000000000000000000000000000000", upstreamTag),
			/Resolve ordinary base/,
		);
	}
});
