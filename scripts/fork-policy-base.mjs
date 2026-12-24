import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Immutable upstream pi release commit that `next` is currently based on.
 * Used as the comparison baseline during the scoped integration merge and as
 * the pi-ownership baseline for `scripts/check-carried-changes.mjs`. Every
 * upstream integration PR must bump this pin to the new pi commit.
 */
export const PINNED_UPSTREAM_TAG = "1a6ac0bd5f435e21e35f1f9314ac24765664820d";

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;

function runGit(root, args) {
	const result = spawnSync("git", args, {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	return result;
}

export function gitOutput(root, args, context) {
	const result = runGit(root, args);
	if (result.status !== 0) {
		const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
		throw new Error(`${context}: git ${args.join(" ")} failed (${detail})`);
	}
	return result.stdout.trim();
}

export function commitExists(root, oid) {
	const result = runGit(root, ["rev-parse", "--verify", "--quiet", `${oid}^{commit}`]);
	if (result.status === 0) return true;
	if (result.status === 1 && !result.stderr.trim()) return false;
	const detail = result.stderr.trim() || `exit ${result.status}`;
	throw new Error(`Unable to inspect commit ${oid}: ${detail}`);
}

function isAncestor(root, ancestor, descendant) {
	const result = runGit(root, ["merge-base", "--is-ancestor", ancestor, descendant]);
	if (result.status === 0) return true;
	if (result.status === 1) return false;
	const detail = result.stderr.trim() || `exit ${result.status}`;
	throw new Error(`Unable to check ancestry ${ancestor}..${descendant}: ${detail}`);
}

function isFirstParentAncestor(root, ancestor, descendant) {
	if (ancestor === descendant) return true;
	if (!isAncestor(root, ancestor, descendant)) return false;
	const parentsLine = gitOutput(root, ["rev-list", "--parents", "-n", "1", ancestor], "Resolve ancestor parents");
	const ancestorParents = parentsLine.split(" ").filter(Boolean).slice(1);
	const args = ["rev-list", "--first-parent", descendant, ...ancestorParents.map((parent) => `^${parent}`)];
	return gitOutput(root, args, "Walk first-parent history").split("\n").includes(ancestor);
}

function readPendingMergeHeads(root) {
	const mergeHeadPath = resolve(root, gitOutput(root, ["rev-parse", "--git-path", "MERGE_HEAD"], "Locate MERGE_HEAD"));
	if (!existsSync(mergeHeadPath)) return [];
	const rawLines = readFileSync(mergeHeadPath, "utf8")
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (rawLines.length === 0) {
		throw new Error(`In-progress MERGE_HEAD at ${mergeHeadPath} is empty.`);
	}
	return rawLines.map((line) => {
		if (!FULL_SHA_PATTERN.test(line)) {
			throw new Error(`In-progress MERGE_HEAD contains invalid revision "${line}".`);
		}
		return gitOutput(root, ["rev-parse", "--verify", `${line}^{commit}`], "Verify MERGE_HEAD commit");
	});
}

function listCommittedMerges(root, ordinaryBase, head) {
	const output = gitOutput(root, ["rev-list", "--merges", "--parents", `${ordinaryBase}..${head}`], "Inspect merges");
	if (!output) return [];
	return output
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [commit, ...parents] = line.split(" ").filter(Boolean);
			if (!commit || parents.length < 2) {
				throw new Error(`Unexpected merge rev-list entry: "${line}"`);
			}
			return { label: `merge commit ${commit}`, parents };
		});
}

/**
 * Return the pinned upstream tag commit when checking the scoped integration merge
 * (committed in ordinaryBase..HEAD or currently in progress via MERGE_HEAD);
 * otherwise return the resolved ordinary comparison base unchanged.
 * Throws visibly on ambiguous or unreadable integration history.
 */
export function resolvePolicyBase(root, ordinaryBaseRef, pinnedTag = PINNED_UPSTREAM_TAG) {
	const ordinaryBase = gitOutput(
		root,
		["rev-parse", "--verify", `${ordinaryBaseRef}^{commit}`],
		`Resolve ordinary base "${ordinaryBaseRef}"`,
	);
	const head = gitOutput(root, ["rev-parse", "--verify", "HEAD^{commit}"], "Resolve HEAD");
	const pendingMergeHeads = readPendingMergeHeads(root);
	const committedMerges = listCommittedMerges(root, ordinaryBase, head);

	const candidates = [...committedMerges];
	if (pendingMergeHeads.length > 0) {
		candidates.push({ label: "in-progress MERGE_HEAD", parents: [head, ...pendingMergeHeads] });
	}

	const tagExists = commitExists(root, pinnedTag);
	const tagMerges = candidates.filter((candidate) => candidate.parents.includes(pinnedTag));

	if (!tagExists) {
		if (tagMerges.length > 0) {
			throw new Error(
				`Pinned upstream tag ${pinnedTag} is referenced by ${tagMerges[0].label} but is missing from the Git object store.`,
			);
		}
		return ordinaryBaseRef;
	}

	if (isAncestor(root, pinnedTag, ordinaryBase)) {
		return ordinaryBaseRef;
	}

	if (tagMerges.length === 0) {
		const tagInHead = isAncestor(root, pinnedTag, head);
		const tagInPending = pendingMergeHeads.some((mergeHead) => isAncestor(root, pinnedTag, mergeHead));
		if (tagInHead || tagInPending) {
			throw new Error(
				`Ambiguous integration history: pinned tag ${pinnedTag} is reachable from HEAD/MERGE_HEAD without a direct integration merge after ${ordinaryBase}.`,
			);
		}
		return ordinaryBaseRef;
	}

	if (tagMerges.length > 1) {
		throw new Error(
			`Ambiguous integration history: found ${tagMerges.length} merges referencing pinned tag ${pinnedTag} (${tagMerges.map((entry) => entry.label).join(", ")}).`,
		);
	}

	const [integration] = tagMerges;
	if (integration.parents.length !== 2) {
		throw new Error(
			`Invalid integration merge (${integration.label}): expected 2 parents, found ${integration.parents.length}.`,
		);
	}
	if (integration.parents[1] !== pinnedTag) {
		throw new Error(
			`Invalid integration merge (${integration.label}): pinned tag ${pinnedTag} must be the second parent, not the first.`,
		);
	}
	if (!isFirstParentAncestor(root, ordinaryBase, integration.parents[0])) {
		throw new Error(
			`Invalid integration merge (${integration.label}): ordinary base ${ordinaryBase} is not in the merge first-parent history of ${integration.parents[0]}.`,
		);
	}

	return pinnedTag;
}
