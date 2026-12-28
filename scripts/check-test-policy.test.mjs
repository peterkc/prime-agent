import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
	await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "junction");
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

async function setupForkBase(t, baselineContent) {
	const { root, base } = await fixture(t);
	const forkMain = baselineContent ? await commitTestFile(root, baselineContent, "Fork baseline") : base;
	git(root, "update-ref", "refs/remotes/fork/main", forkMain);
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
	await writeFile(
		join(root, pyFile),
		'@pytest.mark.flaky(reruns=3, reason="pi-0a1b")\ndef test_flaky():\n    pass\n',
	);
	const result = check(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, new RegExp(`${pyFile}:1 \\[test-retry\\]`));
	assert.doesNotMatch(result.stderr, /pi-0a1b/i);
});

const refusedLoops = {
	"do/while that repeats a reply": 'do {\n\treply = await ask();\n} while (reply === "busy");',
	"while on a length that nothing changes": "while (queue.length) await tick();",
	"await in the condition": "while (!(await ready())) count += 1;",
	"for without a condition": "for (;;) {\n\tawait tick();\n}",
	"no semicolon": "while (queue.length) await tick()",
	"if block as the body": "while (busy()) if (ready) { count += 1; await tick(); }",
	"do without braces": "do await tick(); while (busy());",
	"for-await inside": "while (busy()) for await (const y of ys) use(y);",
	"await using inside": "while (busy()) {\n\tawait using lock = take();\n}",
	"loop inside an allowed loop":
		"// test-policy: allow await-loop -- the outer loop ends after three\nwhile (busy()) {\n\twhile (queue.length) await tick();\n}",
};

const allowedLoops = {
	"allow comment": "// test-policy: allow await-loop -- reads the stream until it ends\nwhile (!(await reader.read()).done);",
	"allow comment on do with await in its condition":
		"// test-policy: allow await-loop -- the fixture ends after three\ndo {\n\tcount += 1;\n} while (await busy());",
	"counted loop": "for (let i = 0; i < 3; i += 1) await tick();",
	"for-of and const inside, no await": "while (busy()) {\n\tfor (const x of xs) use(x);\n\tconst y = take();\n}",
	"for-of loops": "for (const x of xs) await x;\nfor await (const y of ys) use(y);",
	"await after the loop, no semicolon": "while (queue.length) queue.pop()\nawait tick()",
	"regex with a brace": "while (queue.length) /[{(]/.test(queue.pop())\nawait tick()",
	"async work only started": "while (queue.length) jobs.push(async () => { await run(); });",
	"await as a property": "while (queue.length) queue.pop().await();",
	"loop in a string": 'const source = "while (busy()) await tick();";',
};

function loopTests(loops) {
	return Object.entries(loops)
		.map(([title, loop]) => `it("${title}", async () => {\n${loop}\n});\n`)
		.join("");
}

test("refuses new unbounded loops that await", async (t) => {
	const root = await setupForkBase(t);
	await writeFile(join(root, testFile), loopTests(refusedLoops));
	const result = check(root);
	assert.equal(result.status, 1);
	const refused = [...result.stderr.matchAll(/\[await-loop\] (.*?): /g)].map((match) => match[1]);
	assert.deepEqual(refused, Object.keys(refusedLoops));
	assert.match(result.stderr, /test-policy: allow await-loop --/);
});

test("allows bounded loops, loops that do not await, and allowed loops", async (t) => {
	const root = await setupForkBase(t);
	await writeFile(join(root, testFile), loopTests(allowedLoops));
	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
});

test("allows an await loop that the base already has", async (t) => {
	const { root } = await fixture(t);
	const loop = 'it("waits", async () => {\n\twhile (busy()) await tick();\n});\n';
	await commitTestFile(root, loop, "Old loop");
	git(root, "commit", "--allow-empty", "-m", "Branch work");
	await writeFile(join(root, testFile), `const moved = 1;\n${loop}`);
	const result = check(root);
	assert.equal(result.status, 0, result.stderr);
});

test("refuses a new test file that does not parse and names the line", async (t) => {
	const root = await setupForkBase(t);
	await writeFile(join(root, testFile), 'it("existing test", () => {});\nconst broken = ;\n');
	const result = check(root);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /policy\.test\.ts:2 \[unparsable-file\]/);
});

test("reads loops only in JavaScript and TypeScript files", async (t) => {
	const root = await setupForkBase(t);
	const extensions = ["cjs", "cts", "js", "jsx", "md", "mjs", "mts", "tsx"];
	for (const extension of extensions) {
		const path = join(root, `packages/example/test/loop.${extension}`);
		const end = extension === "cjs" ? "return;\n" : "";
		await writeFile(path, `async function wait() {\n\twhile (busy()) await tick();\n}\n${end}`);
	}
	const refused = [...check(root).stderr.matchAll(/loop\.(\w+):2 \[await-loop\]/g)].map((match) => match[1]);
	assert.deepEqual(refused, extensions.filter((extension) => extension !== "md"));
});
