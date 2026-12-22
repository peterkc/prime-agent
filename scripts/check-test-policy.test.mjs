import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = new URL("./check-test-policy.mjs", import.meta.url);
const testFile = "packages/example/test/policy.test.ts";

function cleanGitEnv(root, overrides = {}) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)));
	return {
		...env,
		HOME: root,
		XDG_CONFIG_HOME: join(root, ".xdg-config"),
		GIT_CONFIG_NOSYSTEM: "1",
		...overrides,
	};
}

function git(root, ...args) {
	return execFileSync(
		"git",
		[
			"-C",
			root,
			"-c",
			"user.name=Policy test",
			"-c",
			"user.email=policy@example.invalid",
			"-c",
			"commit.gpgsign=false",
			...args,
		],
		{ encoding: "utf8", env: cleanGitEnv(root), stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

async function commitTestFile(root, content, message) {
	await writeFile(join(root, testFile), content);
	git(root, "add", testFile);
	git(root, "commit", "-m", message);
	return git(root, "rev-parse", "HEAD");
}

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-test-policy-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, "scripts"));
	await mkdir(join(root, "packages/example/test"), { recursive: true });
	await mkdir(join(root, "prime-agent-runtime/test"), { recursive: true });
	await copyFile(script, join(root, "scripts/check-test-policy.mjs"));
	await writeFile(join(root, testFile), 'it("existing test", () => {});\n');
	git(root, "init", "--initial-branch=main");
	git(root, "add", "scripts/check-test-policy.mjs", testFile);
	git(root, "commit", "-m", "Baseline");
	return { root, base: git(root, "rev-parse", "HEAD") };
}

function check(root, env = {}) {
	return spawnSync(process.execPath, [join(root, "scripts/check-test-policy.mjs")], {
		cwd: root,
		encoding: "utf8",
		env: cleanGitEnv(root, { TEST_POLICY_BASE: "", GITHUB_BASE_REF: "", ...env }),
	});
}

test("prefers fork/main over origin/main when fork/main is present (#407)", async (t) => {
	const { root, base: originMain } = await fixture(t);
	git(root, "update-ref", "refs/remotes/origin/main", originMain);
	const forkMain = await commitTestFile(root, 'it.skip("pre-fork-main skip", () => {});\n', "Fork baseline");
	git(root, "update-ref", "refs/remotes/fork/main", forkMain);
	git(root, "commit", "--allow-empty", "-m", "Branch work");

	const clean = check(root);
	assert.equal(clean.status, 0, clean.stderr);
	assert.match(clean.stdout, new RegExp(`against ${forkMain}`));

	await writeFile(join(root, testFile), 'it.skip("pre-fork-main skip", () => {});\nit.skip("branch skip", () => {});\n');
	const rejected = check(root);
	assert.equal(rejected.status, 1);
	assert.match(rejected.stderr, /branch skip: \.skip/);
});

test("uses origin/main when only origin/main is present (#407)", async (t) => {
	const { root, base: originMain } = await fixture(t);
	git(root, "update-ref", "refs/remotes/origin/main", originMain);
	git(root, "commit", "--allow-empty", "-m", "Branch work");

	const clean = check(root);
	assert.equal(clean.status, 0, clean.stderr);
	assert.match(clean.stdout, new RegExp(`against ${originMain}`));

	await writeFile(join(root, testFile), 'it.skip("origin branch skip", () => {});\n');
	const rejected = check(root);
	assert.equal(rejected.status, 1);
	assert.match(rejected.stderr, /origin branch skip: \.skip/);
});

test("falls back to HEAD^ or full scan when neither fork/main nor origin/main exists (#407)", async (t) => {
	const { root } = await fixture(t);
	const rootScan = check(root);
	assert.equal(rootScan.status, 0, rootScan.stderr);
	assert.equal(rootScan.stdout.trim(), "Test policy check passed.");

	await commitTestFile(root, 'it.skip("parent skip", () => {});\n', "Commit with skip");
	const onHead = check(root);
	assert.equal(onHead.status, 1);
	assert.match(onHead.stderr, /parent skip: \.skip/);

	git(root, "commit", "--allow-empty", "-m", "Child commit");
	const afterParent = check(root);
	assert.equal(afterParent.status, 0, afterParent.stderr);
	assert.match(afterParent.stdout, /against HEAD\^/);
});

test("falls back to HEAD^ when HEAD equals fork/main instead of falling through to origin/main (#407)", async (t) => {
	const { root, base: originMain } = await fixture(t);
	git(root, "update-ref", "refs/remotes/origin/main", originMain);
	await commitTestFile(root, 'it.skip("older fork skip", () => {});\n', "Older fork commit");
	git(root, "commit", "--allow-empty", "-m", "Fork main tip");
	const forkMain = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/fork/main", forkMain);

	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /against HEAD\^/);
});

for (const [name, reviewTarget, envFor] of [
	["TEST_POLICY_BASE", (forkMain) => forkMain, (head) => ({ TEST_POLICY_BASE: head, GITHUB_BASE_REF: "review" })],
	["GITHUB_BASE_REF", (_forkMain, head) => head, () => ({ GITHUB_BASE_REF: "review" })],
]) {
	test(`preserves ${name} override precedence over fork/main (#407)`, async (t) => {
		const { root, base: forkMain } = await fixture(t);
		git(root, "update-ref", "refs/remotes/fork/main", forkMain);
		const head = await commitTestFile(root, 'it.skip("branch skip", () => {});\n', "Branch with skip");
		git(root, "update-ref", "refs/remotes/origin/review", reviewTarget(forkMain, head));

		const result = check(root, envFor(head));
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, new RegExp(`against ${head}`));
	});
}
