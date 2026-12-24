#!/usr/bin/env node
// Local pre-PR check for two Testing Policy rules that `npm run check` does not cover: the added test
// line counts and shuffle-seed runs of changed test files. Run it after `npm run check`, so the counts
// include Biome's formatting. It reports tests that outgrow the source without failing, because the PR
// text then names the behaviors the extra tests cover; a failed test run exits 1.
// Usage: node scripts/fork-pr-check.mjs [--base <ref>] [--no-run]
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolvePolicyBase } from "./fork-policy-base.mjs";

const root = resolve(import.meta.dirname, "..");
// Keep in step with testFilePattern in scripts/check-test-policy.mjs.
const testFilePattern =
	/(?:^|\/)(?:test|tests|__tests__)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)vitest\.config\.[cm]?[jt]s$|^prime-agent-runtime\/test\/.*\.py$/;
const codeFilePattern = /\.(?:[cm]?[jt]sx?|py)$/;
const runnableTestPattern = /^(packages\/[^/]+)\/(.+\.(?:test|spec)\.[cm]?[jt]sx?)$/;
const seeds = [17, 43, 101];
const shuffledRunTimeoutMs = 20 * 60_000;

function git(args) {
	return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

function lines(output) {
	return output.split("\n").filter(Boolean);
}

// Count lines as git --numstat does: blank lines count, and a last line without a newline counts too.
function countLines(text) {
	return text.split("\n").length - (text === "" || text.endsWith("\n") ? 1 : 0);
}

function resolveOrdinaryBase() {
	const index = process.argv.indexOf("--base");
	if (index !== -1) {
		const ref = process.argv[index + 1];
		if (!ref) throw new Error("--base requires a git revision.");
		return git(["merge-base", "HEAD", ref]);
	}
	for (const ref of ["fork/next", "origin/next"]) {
		try {
			return git(["merge-base", "HEAD", ref]);
		} catch {}
	}
	throw new Error("Neither fork/next nor origin/next exists; pass --base <ref>.");
}

function resolveBase() {
	return resolvePolicyBase(root, resolveOrdinaryBase());
}

function kindOf(path) {
	if (testFilePattern.test(path)) return "test";
	return codeFilePattern.test(path) ? "source" : undefined;
}

function changes(base) {
	const counts = { test: { added: 0, deleted: 0 }, source: { added: 0, deleted: 0 } };
	const files = [];
	for (const row of lines(git(["diff", "--numstat", "--no-renames", "--diff-filter=d", base]))) {
		const [added, deleted, path] = row.split("\t");
		const kind = kindOf(path);
		files.push(path);
		if (!kind || added === "-") continue;
		counts[kind].added += Number(added);
		counts[kind].deleted += Number(deleted);
	}
	for (const row of lines(git(["diff", "--numstat", "--no-renames", "--diff-filter=D", base]))) {
		const [, deleted, path] = row.split("\t");
		const kind = kindOf(path);
		if (kind && deleted !== "-") counts[kind].deleted += Number(deleted);
	}
	for (const path of lines(git(["ls-files", "--others", "--exclude-standard"]))) {
		const kind = kindOf(path);
		files.push(path);
		if (kind) counts[kind].added += countLines(readFileSync(resolve(root, path), "utf8"));
	}
	return { counts, files };
}

function lineRule({ test, source }) {
	if (source.added === 0 && source.deleted === 0) {
		return test.deleted >= test.added
			? "ok"
			: `test-only change adds ${test.added} test lines and deletes ${test.deleted}; name the covered behaviors in the PR text`;
	}
	return test.added <= source.added
		? "ok"
		: `adds ${test.added} test lines for ${source.added} source lines; name the covered behaviors in the PR text`;
}

// Use the package's own runner: a `node --test` script gets its flags, the seed and the changed files.
function shuffledCommand(pkg, tests, seed) {
	const script = JSON.parse(readFileSync(resolve(root, pkg, "package.json"), "utf8")).scripts?.test ?? "";
	const [command, ...flags] = script.trim().split(/\s+/);
	if (command === "node" && flags.includes("--test")) {
		// Node 24.16.0 and 26.1.0 added the flag; Node 25 lacks it.
		if (!process.allowedNodeEnvironmentFlags.has("--test-random-seed")) {
			throw new Error(`Seeded node --test runs need Node 24.16.0 or 26.1.0 or later; this is ${process.versions.node}.`);
		}
		return ["node", [...flags.filter((flag) => !flag.includes("*")), `--test-random-seed=${seed}`, ...tests]];
	}
	return ["npx", ["vitest", "--run", "--sequence.shuffle", `--sequence.seed=${seed}`, ...tests]];
}

function runShuffled(files) {
	const byPackage = new Map();
	for (const path of files) {
		const match = runnableTestPattern.exec(path);
		if (match) byPackage.set(match[1], [...(byPackage.get(match[1]) ?? []), match[2]]);
	}
	for (const [pkg, tests] of byPackage) {
		for (const seed of seeds) {
			console.log(`\n${pkg}, seed ${seed}: ${tests.join(" ")}`);
			const [command, args] = shuffledCommand(pkg, tests, seed);
			const result = spawnSync(command, args, {
				cwd: resolve(root, pkg),
				stdio: "inherit",
				timeout: shuffledRunTimeoutMs,
			});
			if (result.error?.code === "ETIMEDOUT") {
				console.error(
					`${pkg}, seed ${seed}: shuffled test run hit the time limit (${shuffledRunTimeoutMs / 1000}s). Test processes may still be running and must be stopped by hand.`,
				);
				return false;
			}
			if (result.status !== 0) return false;
		}
	}
	if (byPackage.size === 0) console.log("\nNo changed test files to run.");
	return true;
}

const base = resolveBase();
const { counts, files } = changes(base);
console.log(`Base ${base.slice(0, 9)}`);
console.log(`Source lines +${counts.source.added} -${counts.source.deleted}`);
console.log(`Test lines   +${counts.test.added} -${counts.test.deleted}`);
console.log(`Line rule: ${lineRule(counts)}`);
if (!process.argv.includes("--no-run") && !runShuffled(files)) process.exit(1);
