#!/usr/bin/env node
// Advisory check on next: warns when a PR changes a pi-owned file without a
// CARRIED-CHANGES.md entry update covering that path. Skips upstream integration
// PRs that bump PINNED_UPSTREAM_TAG in scripts/fork-policy-base.mjs. Exits 0 on
// warnings; exits nonzero on invalid arguments or unreadable Git history.
// Usage: node scripts/check-carried-changes.mjs [--base <ref>]
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { commitExists, gitOutput, PINNED_UPSTREAM_TAG } from "./fork-policy-base.mjs";

const root = resolve(import.meta.dirname, "..");
const LEDGER_PATH = "CARRIED-CHANGES.md";
const POLICY_BASE_PATH = "scripts/fork-policy-base.mjs";
const PIN_EXPORT_PATTERN = /export\s+const\s+PINNED_UPSTREAM_TAG\s*=\s*["']([0-9a-f]{40})["']/;

function parseArgs(argv) {
	let baseArg;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--base") {
			const value = argv[i + 1];
			if (!value || value.startsWith("-")) {
				throw new Error("--base requires a git revision.");
			}
			baseArg = value;
			i += 1;
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}
	return { baseArg };
}

function resolveOrdinaryBase(cwd, baseArg) {
	if (baseArg) {
		if (!commitExists(cwd, baseArg)) {
			throw new Error(`Unable to resolve base revision "${baseArg}".`);
		}
		return gitOutput(cwd, ["merge-base", "HEAD", baseArg], `Resolve merge-base with "${baseArg}"`);
	}
	for (const ref of ["fork/next", "origin/next"]) {
		if (commitExists(cwd, ref)) {
			return gitOutput(cwd, ["merge-base", "HEAD", ref], `Resolve merge-base with "${ref}"`);
		}
	}
	throw new Error("No comparison base found: neither fork/next nor origin/next exists; pass --base <ref>.");
}

function detectPinChange(cwd, ordinaryBase) {
	const hasPolicyFile = gitOutput(
		cwd,
		["ls-tree", "--name-only", ordinaryBase, "--", POLICY_BASE_PATH],
		`Check ${POLICY_BASE_PATH} at ${ordinaryBase}`,
	);
	if (!hasPolicyFile) {
		return `${POLICY_BASE_PATH} added with pin ${PINNED_UPSTREAM_TAG.slice(0, 9)}`;
	}
	const baseSource = gitOutput(
		cwd,
		["show", `${ordinaryBase}:${POLICY_BASE_PATH}`],
		`Read ${POLICY_BASE_PATH} at ${ordinaryBase}`,
	);
	const match = PIN_EXPORT_PATTERN.exec(baseSource);
	if (!match || match[1] !== PINNED_UPSTREAM_TAG) {
		const prev = match ? match[1].slice(0, 9) : "unset";
		return `PINNED_UPSTREAM_TAG changed ${prev} -> ${PINNED_UPSTREAM_TAG.slice(0, 9)}`;
	}
	return null;
}

function parseLedgerEntries(text) {
	const sections = [];
	let current = null;
	let inFiles = false;

	for (const line of text.split(/\r?\n/)) {
		if (/^##\s+/.test(line)) {
			current = { lines: [line], files: new Set() };
			sections.push(current);
			inFiles = false;
			continue;
		}
		if (!current) continue;
		current.lines.push(line);
		if (/^-\s+\*\*Files\b/.test(line)) {
			inFiles = true;
		} else if (inFiles && /^-\s+\*\*/.test(line)) {
			inFiles = false;
		}
		if (!inFiles) continue;
		for (const match of line.matchAll(/`([^`]+)`/g)) {
			current.files.add(match[1]);
		}
	}

	return sections.map((section) => ({
		body: section.lines.join("\n").trimEnd(),
		files: section.files,
	}));
}

function collectCoveredPaths(baseEntries, headEntries) {
	const baseCounts = new Map();
	for (const entry of baseEntries) {
		baseCounts.set(entry.body, (baseCounts.get(entry.body) ?? 0) + 1);
	}

	const headCounts = new Map();
	const allHeadFiles = new Set();
	for (const entry of headEntries) {
		headCounts.set(entry.body, (headCounts.get(entry.body) ?? 0) + 1);
		for (const file of entry.files) {
			allHeadFiles.add(file);
		}
	}

	const covered = new Set();
	// Paths listed by an added or changed head entry.
	for (const entry of headEntries) {
		const remaining = baseCounts.get(entry.body) ?? 0;
		if (remaining > 0) {
			baseCounts.set(entry.body, remaining - 1);
			continue;
		}
		for (const file of entry.files) {
			covered.add(file);
		}
	}
	// Paths listed by a removed or changed base entry when another head entry still lists them.
	for (const entry of baseEntries) {
		const remaining = headCounts.get(entry.body) ?? 0;
		if (remaining > 0) {
			headCounts.set(entry.body, remaining - 1);
			continue;
		}
		for (const file of entry.files) {
			if (allHeadFiles.has(file)) {
				covered.add(file);
			}
		}
	}
	return covered;
}

function escapeActionsValue(value) {
	return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function escapeActionsData(value) {
	return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function main() {
	const { baseArg } = parseArgs(process.argv.slice(2));
	const upstreamCommit = gitOutput(
		root,
		["rev-parse", "--verify", `${PINNED_UPSTREAM_TAG}^{commit}`],
		`Resolve pinned upstream commit "${PINNED_UPSTREAM_TAG}"`,
	);
	const ordinaryBase = resolveOrdinaryBase(root, baseArg);

	const pinChangeReason = detectPinChange(root, ordinaryBase);
	if (pinChangeReason) {
		console.log(`Skipping ${LEDGER_PATH} check: upstream integration PR (${pinChangeReason}).`);
		return;
	}

	const baseLedgerText = gitOutput(
		root,
		["show", `${ordinaryBase}:${LEDGER_PATH}`],
		`Read ${LEDGER_PATH} at ${ordinaryBase}`,
	);
	const workingLedgerPath = resolve(root, LEDGER_PATH);
	const headLedgerText = existsSync(workingLedgerPath) ? readFileSync(workingLedgerPath, "utf8") : "";
	const baseEntries = parseLedgerEntries(baseLedgerText);
	const headEntries = parseLedgerEntries(headLedgerText);

	const piOwnedFiles = new Set(
		gitOutput(root, ["ls-tree", "-r", "--name-only", "-z", upstreamCommit], "List pi-owned files")
			.split("\0")
			.filter(Boolean),
	);
	const changedPiFiles = gitOutput(
		root,
		["-c", "core.fileMode=true", "diff", "--no-renames", "--name-only", "-z", ordinaryBase, "--"],
		"List changed files against base",
	)
		.split("\0")
		.filter((path) => path && piOwnedFiles.has(path));

	let effectiveChanges = [];
	if (changedPiFiles.length > 0) {
		const differingFromPi = new Set(
			gitOutput(
				root,
				["-c", "core.fileMode=true", "diff", "--no-renames", "--name-only", "-z", upstreamCommit, "--"],
				"Compare working tree against pinned upstream commit",
			)
				.split("\0")
				.filter(Boolean),
		);
		effectiveChanges = changedPiFiles.filter((path) => differingFromPi.has(path)).sort();
	}

	const coveredPaths = collectCoveredPaths(baseEntries, headEntries);
	const missing = effectiveChanges.filter((path) => !coveredPaths.has(path));

	if (missing.length === 0) {
		console.log(
			`${LEDGER_PATH} check passed against ${ordinaryBase.slice(0, 9)} (upstream ${upstreamCommit.slice(0, 9)}).`,
		);
		return;
	}

	const isActions = process.env.GITHUB_ACTIONS === "true";
	for (const path of missing) {
		const message = `${path} is owned by pi (at ${upstreamCommit.slice(0, 9)}) and changed without an added or changed ${LEDGER_PATH} entry.`;
		if (isActions) {
			console.log(
				`::warning file=${escapeActionsValue(path)},title=Missing ${LEDGER_PATH} entry::${escapeActionsData(message)}`,
			);
		} else {
			console.log(`WARNING: ${message}`);
		}
	}
}

main();
