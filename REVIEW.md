# Review instructions

This fork of Prime Agent contains the coding agent, terminal UI, and runtime.
`main` carries the maintained fork. `next` carries the fork rebuild.

Review the exact head against the PR base in this fork. Read the owner files
from that base. Report one finding per defect, with the location, trigger,
observable effect, and a focused fix. Name any files you skipped and why.

## Severity

- **Blocking:** A proven defect in what the change must deliver, a failed
  required check, or a broken safety, privacy, or approval rule. Use `critical`,
  `high`, `medium`, or `low` for impact. Severity alone does not block.
- **Advisory:** Optional tests or hardening. A smaller version that preserves
  behavior is a suggested fix, not a blocker on its own.
- **Pre-existing:** A defect the change did not introduce or worsen. It blocks
  only if it prevents the change from meeting a requirement or passing a
  required check.
  The PR's review coordinator, not the reviewer, files a deferred or
  pre-existing finding as a GitHub issue in the repository the code belongs
  to. Keep private data out of the public fork.

Claude Code Review markers: mark every Blocking finding **Important**, mark
Advisory findings **Nit** at most, and mark Pre-existing findings
**Pre-existing**. State the impact level in the finding text.

## What to flag

- A PR aimed at upstream or the wrong fork base. Review against this fork's
  `main`, or `next` for the rebuild. Never use upstream `main` as the base.
- Workstation paths, private IDs, or secrets in new tracked content or PR text.
  Cite a secret's location without quoting its value.
- Changed behavior without a test that would fail if it broke. Flag bypasses
  of the base's Testing Policy, including a test that depends on live providers
  or passes only after a retry. Check the changed tests, not just the CI result.
- On `main`, daemon wire changes that break the compatibility rules in the
  development guidance.
- Missing or incorrect `.changes` fragments when the base's changelog rules
  require them. Flag any direct edit to `packages/*/CHANGELOG.md` outside
  release work.
- A failing Fork CI run on the reviewed head. The base's `npm run check`,
  test-policy checker and fork PR checker run locally; a hosted reviewer does
  not flag the absence of their output. The check command can write files. Do
  not run it in a shared checkout.

## What to skip

- Skip generated output and unchanged vendored code for line-by-line review.
  Review their source, inputs, or provenance. Flag edits to generated model data
  that bypass its generator, or catalog snapshots added against the base rules.
- Skip incidental lockfile churn unless dependencies, integrity, or install
  behavior changed. Apply the base's dependency policy when they do.
- Skip history already on the base and the `upstream` mirror. Do not skip a PR
  change that modifies the mirror workflow or reenables upstream CI in this fork.
- Skip style-only findings and duplicate lint comments.

## Where the rules live

- [Development guidance](AGENTS.md): read Commands, Testing Policy, changelog
  rules, and the sections for the code you are reviewing at the PR base.
- [Package scripts](package.json), [test-policy checker](scripts/check-test-policy.mjs),
  [fork PR checker](scripts/fork-pr-check.mjs), and [Fork CI](.github/workflows/fork-ci.yml).
  Read the base's workflow. Do not infer fork checks from upstream workflow files.

Local clone paths and PR coordination belong in local-only operator docs.
