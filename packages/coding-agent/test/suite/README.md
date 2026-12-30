# Coding agent suite tests

Use `test/suite/` for the new harness-based test suite around `AgentSession` and `AgentSessionRuntime`.

Rules:
- Use `test/suite/harness.ts`
- Use the faux provider from `packages/ai/src/providers/faux.ts`
- Do not use real provider APIs, real API keys, network calls, or paid tokens
- Keep these tests CI-safe and deterministic
- Extend `test/suite/harness.ts` when broader deterministic integration coverage needs a missing capability

Organization:
- Put broad lifecycle and characterization tests directly under `test/suite/`
- Put a regression test in the existing suite for the module that broke, with the issue number in the test name
- Do not create one file per issue; the files under `test/suite/regressions/` are older than this rule
