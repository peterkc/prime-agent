# Carried changes

This ledger records fork changes to files pi owns. Keep pi's file as the base and
carry only the differences the fork needs. Every PR that adds or changes a carried
difference must update its entry in the same PR.

Each entry gives its **files**, **reason**, **kind** (`upstreamable hook`,
`required integration`, `intentional difference` or `upstream backport`) and
**removal condition**.
New fork-only files are not changes to pi-owned files.

## Fork development rules

- **Files:** `AGENTS.md`
- **Reason:** Keep the fork's Testing Policy, seven-day dependency age with the
  approved exemptions, per-package `.changes` fragments and no-autonomous-merge
  rule alongside pi's current development instructions.
- **Kind:** intentional difference
- **Removal condition:** Remove each fork rule when pi adopts it or the fork owner
  explicitly retires it. Fragment folding remains the fork release owner's work.

## Dependency release age

- **Files:** `.npmrc`, `README.md`
- **Reason:** Set a seven-day release age while keeping `save-exact=true` and the
  approved `@cotal-ai/core` and `@earendil-works/*` exemptions.
- **Kind:** intentional difference
- **Removal condition:** Remove this difference when pi's settings match, or the
  fork owner changes the approved dependency-age policy.

## Fork checks in the root check chain

- **Files:** `package.json`
- **Reason:** Run the fork's test-policy scan and push-guard fixtures after all of
  pi's existing check steps. The scan requires a `next` merge base unless the caller
  supplies the existing explicit base override.
- **Kind:** required integration
- **Removal condition:** Remove the appended checks when pi supplies equivalent
  checks, or the fork owner retires the corresponding policy or guard.

## Allow the inherited daemon test paths

- **Files:** `packages/env/test/process.test.ts`, `packages/env/test/build-daemon.ts`
- **Reason:** Name the policy exceptions for the inherited stalled-link test's
  timer and failure timeout, and for the setup override that selects a prebuilt
  daemon without skipping tests. The test and setup behavior are unchanged.
- **Kind:** required integration
- **Removal condition:** Remove each annotation when the corresponding pi code
  no longer uses the exception or the fork policy no longer requires it.

## Baseten test after the live catalog dropped GLM-5.2-Fast

- **Files:** `packages/ai/test/baseten-models.test.ts`
- **Reason:** `npm run hydrate:model-data` builds the catalog from live sources,
  which no longer list `zai-org/GLM-5.2-Fast`, so the v1.7.0 test fails the type
  check in `npm run check` and Fork CI. Carries upstream pi commit
  `1ee6281d5679e8cc27233d5ef06f976b800ba487` unchanged.
- **Kind:** upstream backport
- **Removal condition:** Remove when `next` moves to a pi release that contains
  `1ee6281d5679e8cc27233d5ef06f976b800ba487`.
