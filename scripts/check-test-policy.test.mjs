import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = new URL("./check-test-policy.mjs", import.meta.url);
const policyBaseScript = new URL("./fork-policy-base.mjs", import.meta.url);
const testFile = "packages/example/test/policy.test.ts";

function git(root, ...args) {
	return execFileSync(
		"git",
		["-C", root, "-c", "user.name=Policy test", "-c", "user.email=policy@example.invalid", "-c", "commit.gpgsign=false", ...args],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	).trim();
}

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), "pi-test-policy-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, "scripts"));
	await mkdir(join(root, "packages/example/test"), { recursive: true });
	await copyFile(script, join(root, "scripts/check-test-policy.mjs"));
	await copyFile(policyBaseScript, join(root, "scripts/fork-policy-base.mjs"));
	await writeFile(join(root, "packages/example/test/policy.test.ts"), 'it("existing test", () => {});\n');
	git(root, "init", "--initial-branch=policy");
	git(root, "add", "scripts/check-test-policy.mjs", "packages/example/test/policy.test.ts");
	git(root, "commit", "-m", "Policy baseline");
	return { root, base: git(root, "rev-parse", "HEAD") };
}

function check(root, env = {}) {
	return spawnSync(process.execPath, [join(root, "scripts/check-test-policy.mjs")], {
		cwd: root,
		encoding: "utf8",
		env: { ...process.env, TEST_POLICY_BASE: "", GITHUB_BASE_REF: "", ...env },
	});
}

test("uses next merge bases, rejects a new skip, and resolves refs again after removal and re-adding", async (t) => {
	const { root, base } = await fixture(t);
	git(root, "update-ref", "refs/remotes/fork/next", base);
	const initial = check(root);
	assert.equal(initial.status, 0, initial.stderr);
	assert.match(initial.stdout, new RegExp(`against ${base}`));
	await writeFile(join(root, "packages/example/test/policy.test.ts"), 'it.skip("new skip", () => {});\n');
	const rejected = check(root);
	assert.equal(rejected.status, 1);
	assert.match(rejected.stderr, /packages\/example\/test\/policy\.test\.ts:1.*new skip: \.skip/);
	git(root, "add", "packages/example/test/policy.test.ts");
	git(root, "commit", "-m", "Add a fixture violation");
	git(root, "update-ref", "refs/remotes/origin/next", "HEAD");
	assert.equal(check(root).status, 1, "fork/next takes precedence over origin/next");
	git(root, "update-ref", "-d", "refs/remotes/fork/next");
	const fallback = check(root);
	assert.equal(fallback.status, 0, fallback.stderr);
	assert.match(fallback.stdout, new RegExp(`against ${git(root, "rev-parse", "HEAD")}`));
	git(root, "update-ref", "refs/remotes/fork/next", base);
	assert.equal(check(root).status, 1, "re-added fork/next restores the older baseline");
});

test("uses the shared ancestor when HEAD and next diverge, without allowing next-side violations on HEAD", async (t) => {
	const { root, base } = await fixture(t);
	git(root, "checkout", "-b", "next-side");
	await writeFile(join(root, "packages/example/test/policy.test.ts"), 'it.skip("diverged skip", () => {});\n');
	git(root, "add", "packages/example/test/policy.test.ts");
	git(root, "commit", "-m", "Next-side violation");
	git(root, "update-ref", "refs/remotes/fork/next", "HEAD");
	git(root, "checkout", "policy");
	git(root, "commit", "--allow-empty", "-m", "Diverged HEAD");
	const initial = check(root);
	assert.equal(initial.status, 0, initial.stderr);
	await writeFile(join(root, "packages/example/test/policy.test.ts"), 'it.skip("diverged skip", () => {});\n');
	const rejected = check(root);
	assert.equal(rejected.status, 1);
	assert.match(rejected.stderr, /packages\/example\/test\/policy\.test\.ts:1.*diverged skip: \.skip/);
	assert.match(initial.stdout, new RegExp(`against ${base}`));
});

test("rejects missing next refs even when origin/main and HEAD parent exist", async (t) => {
	const { root, base } = await fixture(t);
	git(root, "update-ref", "refs/remotes/origin/main", base);
	git(root, "commit", "--allow-empty", "-m", "Parent fallback must not apply");
	const result = check(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /No test-policy base: neither fork\/next nor origin\/next has a merge base with HEAD/);
	assert.doesNotMatch(result.stdout, /Test policy check passed/);
});

for (const [name, env] of [
	["explicit base", { TEST_POLICY_BASE: "HEAD", GITHUB_BASE_REF: "review" }],
	["GitHub PR base", { GITHUB_BASE_REF: "review" }],
]) {
	test(`preserves ${name} precedence over the next refs`, async (t) => {
		const { root, base } = await fixture(t);
		git(root, "update-ref", "refs/remotes/fork/next", base);
		await writeFile(join(root, "packages/example/test/policy.test.ts"), 'it.skip("baseline skip", () => {});\n');
		git(root, "add", "packages/example/test/policy.test.ts");
		git(root, "commit", "-m", "Existing baseline violation");
		git(root, "update-ref", "refs/remotes/origin/review", name === "explicit base" ? base : "HEAD");
		const result = check(root, env);
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			result.stdout,
			name === "explicit base" ? /Test policy check passed against HEAD\./ : /Test policy check passed against/,
		);
	});
}

test("falls through when TEST_POLICY_BASE does not resolve, preserving GITHUB_BASE_REF and next fallback order", async (t) => {
	const { root, base } = await fixture(t);
	git(root, "update-ref", "refs/remotes/fork/next", base);
	await writeFile(join(root, "packages/example/test/policy.test.ts"), 'it.skip("baseline skip", () => {});\n');
	git(root, "add", "packages/example/test/policy.test.ts");
	git(root, "commit", "-m", "Commit after base");
	const head = git(root, "rev-parse", "HEAD");
	git(root, "update-ref", "refs/remotes/origin/review", head);

	const viaGithubRef = check(root, { TEST_POLICY_BASE: "nonexistent-ref", GITHUB_BASE_REF: "review" });
	assert.equal(viaGithubRef.status, 0, viaGithubRef.stderr);
	assert.match(viaGithubRef.stdout, new RegExp(`Test policy check passed against ${head}\\.`));

	const viaNext = check(root, { TEST_POLICY_BASE: "nonexistent-ref" });
	assert.equal(viaNext.status, 1, "must fall through to fork/next and reject the new skip");
	assert.match(viaNext.stderr, /packages\/example\/test\/policy\.test\.ts:1.*baseline skip: \.skip/);
});

for (const [rules, reason, expected] of [
	["test-retry, explicit-test-timeout", "Upstream test options are unchanged", []],
	["test-retry", "Upstream test options are unchanged", ["explicit-test-timeout"]],
	["test-retry, explicit-test-timout", "Upstream test options are unchanged", ["test-retry", "explicit-test-timeout"]],
	["test-retry, fixed-resource", "Upstream test options are unchanged", ["explicit-test-timeout"]],
	["test-retry, explicit-test-timeout", "Too short", ["test-retry", "explicit-test-timeout"]],
]) {
	test(`allows only the named known test-policy rules (${rules}; ${reason})`, async (t) => {
		const { root, base } = await fixture(t);
		git(root, "update-ref", "refs/remotes/fork/next", base);
		await writeFile(
			join(root, "packages/example/test/policy.test.ts"),
			`// test-policy: allow ${rules} -- ${reason}\nit("upstream options", { retry: 3, timeout: 60000 }, () => {});\n`,
		);
		const result = check(root);
		assert.equal(result.status, expected.length === 0 ? 0 : 1, result.stderr);
		assert.deepEqual([...result.stderr.matchAll(/policy\.test\.ts:2 \[([a-z-]+)\]/g)].map((match) => match[1]), expected);
	});
}

async function setupForkBase(t, baselineContent) {
	const { root, base } = await fixture(t);
	let forkNext = base;
	if (baselineContent) {
		await writeFile(join(root, testFile), baselineContent);
		git(root, "add", testFile);
		git(root, "commit", "-m", "Fork baseline");
		forkNext = git(root, "rev-parse", "HEAD");
	}
	git(root, "update-ref", "refs/remotes/fork/next", forkNext);
	git(root, "commit", "--allow-empty", "-m", "Branch work");
	return root;
}

test("rejects added literal test titles with a private tracker ID and redacts the ID", async (t) => {
	const root = await setupForkBase(t);
	const cases = [
		['it("pi-0a1b: keeps the row selected", () => {});', "pi-0a1b", 2],
		['it("PI-0A1B: uppercase tracker ID", () => {});', "PI-0A1B", 2],
		["test('pi-9z8y7.2: handles empty list', () => {});", "pi-9z8y7", 2],
		['it("pi-qwert: digit-free five-letter ID", () => {});', "pi-qwert", 2],
		['test("pa-zxyw.1: digit-free four-letter ID", () => {});', "pa-zxyw", 2],
		['it("pi-a1b: three-character ID with digit", () => {});', "pi-a1b", 2],
		['it("pi-agent fixes pi-qwert", () => {});', "pi-qwert", 2],
		['describe(`pa-3c4d: suite title`, () => {});', "pa-3c4d", 2],
		['it.concurrent("pi-2b3c: runs concurrently", () => {});', "pi-2b3c", 2],
		['test.skipIf(false)("pi-4d5e: conditional variant", () => {});', "pi-4d5e", 2],
		['it.each([1, 2].map((n) => [n]))("pi-5e6f: nested each %i", () => {});', "pi-5e6f", 2],
		['it.each<number>([1, 2])("pi-3d4e: generic each %i", () => {});', "pi-3d4e", 2],
		['it.each<[string, () => void]>([])("pi-3d4e: arrow generic", () => {});', "pi-3d4e", 2],
		['it.each<Array<[string, number]>>([])("pi-3d4e: nested generic", () => {});', "pi-3d4e", 2],
		['describe.each`a | b\n1 | 2`("pi-6f7g: table suite", () => {});', "pi-6f7g", 3],
		['test.for([1])("pi-7g8h: vitest for", () => {});', "pi-7g8h", 2],
		['it(\n\t"pi-8h9i: multiline call",\n\t() => {},\n);', "pi-8h9i", 3],
		['it(`first line\npi-8h9i: second line`, () => {});', "pi-8h9i", 3],
	];
	for (const [snippet, id, expectedLine] of cases) {
		await writeFile(join(root, testFile), `it("existing test", () => {});\n${snippet}\n`);
		const result = check(root);
		assert.equal(result.status, 1, `expected failure for: ${snippet}`);
		assert.match(result.stderr, new RegExp(`${testFile}:${expectedLine} \\[private-tracker-id\\]`));
		assert.doesNotMatch(result.stderr, new RegExp(id, "i"), "must not leak tracker ID");
	}
});

test("allows an unchanged existing test title with a private tracker ID", async (t) => {
	const existing = 'it("pi-0a1b: legacy title", () => {});\n';
	const root = await setupForkBase(t, existing);
	await writeFile(join(root, testFile), `it("added above", () => {});\n${existing}`);
	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
});

test("rejects changing an existing test title while keeping its private tracker ID", async (t) => {
	const root = await setupForkBase(t, 'it("pi-0a1b: old wording", () => {});\n');
	await writeFile(join(root, testFile), 'it("pi-0a1b: updated wording", () => {});\n');
	const result = check(root);
	assert.equal(result.status, 1, "expected edited title keeping tracker ID to fail");
	assert.match(result.stderr, new RegExp(`${testFile}:1 \\[private-tracker-id\\]`));
	assert.doesNotMatch(result.stderr, /pi-0a1b/i);
});

test("allows public GitHub issue references and known public pi-* words in test titles", async (t) => {
	const root = await setupForkBase(t);
	await writeFile(
		join(root, testFile),
		[
			'it("keeps the row selected (#123)", () => {});',
			'test("handles peterkc/prime-agent#492 cleanly", () => {});',
			'test("ignores api-1234 with leading word characters", () => {});',
			'describe("pi-agent, PI-AGENT, pi-coding-agent, pi-mono, pi-tui, and pi-env", () => {});',
			"",
		].join("\n"),
	);
	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
});

test("allows tracker-shaped strings outside test titles", async (t) => {
	const root = await setupForkBase(t);
	await writeFile(
		join(root, testFile),
		[
			"// comment mentioning pi-0a1b",
			'// it("pi-0a1b: commented-out test", () => {});',
			'const fixtureSource = \'it("pi-0a1b: test call inside string", () => {});\';',
			'const slug = "pi-0a1b";',
			'const re = /pi-0a1b/;',
			'it("accepts workspace slugs", () => {',
			'\tcontext.editor.setText("pi-0a1b");',
			'\tassert.equal(re.test("pi-0a1b"), true);',
			'\tassert.equal(slug, "pi-0a1b");',
			'\tassert.ok(fixtureSource.length > 0);',
			"});",
			'it.each(["pi-0a1b"])("handles input %s", () => {});',
			"",
		].join("\n"),
	);
	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
});

test("allows an explicit test-policy suppression comment above a private-tracker-id title", async (t) => {
	const root = await setupForkBase(t);
	await writeFile(
		join(root, testFile),
		[
			'it("existing test", () => {});',
			"// test-policy: allow private-tracker-id -- public protocol token matching shape",
			'it("pi-0a1b: protocol token case", () => {});',
			"",
		].join("\n"),
	);
	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
});

test("redacts private tracker IDs in other test-policy violation details", async (t) => {
	const root = await setupForkBase(t);
	const pyFile = "prime-agent-runtime/test/policy_test.py";
	await mkdir(join(root, "prime-agent-runtime/test"), { recursive: true });
	await writeFile(
		join(root, pyFile),
		'@pytest.mark.flaky(reruns=3, reason="pi-0a1b")\ndef test_flaky():\n    pass\n',
	);
	const result = check(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, new RegExp(`${pyFile}:1 \\[test-retry\\]`));
	assert.doesNotMatch(result.stderr, /pi-0a1b/i);
});
