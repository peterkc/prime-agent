# Carried changes

This ledger records fork changes to files pi owns. Keep pi's file as the base and
carry only the differences the fork needs. Every PR that adds or changes a carried
difference must update its entry in the same PR.

Each entry gives its **files**, **reason**, **kind** (`upstreamable hook`,
`required integration`, `intentional difference` or `upstream backport`) and
**removal condition**.
New fork-only files are not changes to pi-owned files. Separate entries record
their behavior and when it can be retired.

Removal conditions name the main behaviors, not every behavior. Before removing
a fork-only file, read it, its tests and its docs. Keep or move every behavior
still needed, including wiring covered by another entry.


## Stage 2c: project Python skills on `sys.path` (AC-7)

- **Files:**
  - `packages/prime/src/kernel-setup.ts`
  - `packages/prime/src/ipython.ts`
  - `packages/prime/runtime/src/rlm/repl.py`
  - `packages/prime/runtime/src/rlm/skill.py`
  - `packages/prime/README.md`
  - `packages/prime/docs/privacy.md`
- **Reason:** Unlike fork `main` (which installs project Python skills into the
  shared kernel venv), `pi-agent kernel setup` installs only the user's own
  local Python skills editable into `kernel-venv` with locked runtime
  constraints. Trusted project Python skills are not installed or copied; their
  package roots (`<skill>/src`, or `<skill>` for flat layout) are inserted on
  `sys.path` when the kernel starts (before saved variables are restored), right
  after `site-packages` (and Prime's editable runtime root) and ahead of
  editable user skills' `.pth` paths, while untrusted projects add no paths. **Limits:** packages and console scripts of project skills are not
  installed, declared versions are not checked, and a missing package raises
  Python's normal `ModuleNotFoundError`. A skill that needs another package goes
  in the user's own skills folder, followed by `pi-agent kernel setup`.
- **Kind:** intentional difference (differs from fork `main`; Prime-only files).
- **Removal condition:** Remove if project-scoped Python skill installation is
  later adopted or upstream pi defines a unified Python skill lifecycle.

## Stage 2c: hosted worker project trust export (AC-9)

- **Files:**
  - `packages/coding-agent/src/index.ts`
- **Reason:** Export `resolveProjectTrusted` and `ResolveProjectTrustedOptions`
  from `@earendil-works/pi-coding-agent` so Prime's hosted worker resource
  loader (`packages/prime/src/daemon/worker.ts`) evaluates headless project
  trust through the same native path as `sdk.ts` instead of hardcoding
  `projectTrusted: false`.
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when upstream pi exports
  `resolveProjectTrusted` and `ResolveProjectTrustedOptions` from
  `@earendil-works/pi-coding-agent`.

## Stage 2c: origin-aware async MCP config value resolution (D6 / AC-8)

- **Files:**
  - `packages/coding-agent/src/core/resolve-config-value.ts`
  - `packages/coding-agent/src/extensions/mcp/config.ts`
  - `packages/coding-agent/src/index.ts`
  - `packages/coding-agent/test/resolve-config-value.test.ts`
- **Reason:** Add and export async origin-aware MCP config value helpers
  (`resolveMcpServerConfigValuesAsync`, `resolveMcpOAuthClientSecretAsync`,
  `mcpNamespace`, and typed `ConfigValueResolutionError`) keyed on
  `entry.scope === "extension"` so Prime's Python MCP host
  (`packages/prime/src/daemon/mcp-host.ts`) sends extension-registered `headers`,
  `env`, and `oauth.clientSecret` verbatim while resolving `mcp.json` references
  asynchronously off the host event loop without altering pi's native MCP
  runtime (`runtime.ts`).
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when upstream pi exports async origin-aware MCP
  config value helpers and a typed config resolution error from
  `@earendil-works/pi-coding-agent`.

## Stage 2c: direct interactive CLI external SIGINT shutdown (#312)

- **Files:**
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
  - `packages/coding-agent/test/suite/regressions/5080-signal-shutdown-extension-cleanup.test.ts`
- **Reason:** Bind external `SIGINT` in `InteractiveMode.registerSignalHandlers()`
  to graceful `shutdown({ fromSignal: true })` (exit `0`, matching pi's `SIGTERM`
  and `SIGHUP` finalizer) so `session_shutdown` and the final Python kernel
  snapshot flush before exit, while keeping `handleCtrlZ()` suspend ignoring
  `SIGINT` until `SIGCONT` (or `SIGTSTP` failure).
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when upstream pi handles external `SIGINT` in
  `InteractiveMode.registerSignalHandlers()` while preserving Ctrl+Z suspend
  handling.

## Stage 2c: pi-agent shared resources and private state

- **Files:**
  - `packages/coding-agent/.changes/locations-input.md`
   - `packages/coding-agent/docs/configuration.md`
   - `packages/coding-agent/docs/security.md`
   - `packages/coding-agent/docs/sessions.md`
   - `packages/coding-agent/docs/settings.md`
   - `packages/coding-agent/src/cli.ts`
   - `packages/coding-agent/src/migrations.ts` (removed)
   - `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
   - `packages/coding-agent/test/config-value-migration.test.ts` (removed)
   - `packages/coding-agent/test/deleted-cwd.test.ts`
   - `packages/coding-agent/test/keybindings-migration.test.ts` (removed)
   - `packages/coding-agent/test/keybindings.test.ts`
   - `packages/coding-agent/test/mcp-command.test.ts`
   - `packages/coding-agent/test/model-registry.test.ts`
   - `packages/coding-agent/test/session-manager/storage-backend.test.ts`
   - `packages/coding-agent/test/suite/regressions/5661-uppercase-header-values.test.ts` (removed)
  - `packages/coding-agent/docs/sdk.md`
  - `package-lock.json` (generated Prime bin metadata only)
  - `packages/coding-agent/package.json`
  - `packages/coding-agent/src/cli/agent-dir-arg.ts`
  - `packages/coding-agent/src/cli/args.ts`
  - `packages/coding-agent/src/cli/auth-command.ts`
  - `packages/coding-agent/src/config.ts`
  - `packages/coding-agent/src/core/agent-session-services.ts`
  - `packages/coding-agent/src/core/auth-storage.ts`
  - `packages/coding-agent/src/core/extensions/loader.ts`
  - `packages/coding-agent/src/core/model-runtime.ts`
  - `packages/coding-agent/src/core/package-manager.ts`
  - `packages/coding-agent/src/core/project-trust.ts`
  - `packages/coding-agent/src/core/prompt-templates.ts`
  - `packages/coding-agent/src/core/radius-mcp.ts`
  - `packages/coding-agent/src/core/resource-loader.ts`
  - `packages/coding-agent/src/core/sdk.ts`
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/src/core/settings-manager.ts`
  - `packages/coding-agent/src/core/skills.ts`
  - `packages/coding-agent/src/core/trust-manager.ts`
  - `packages/coding-agent/src/extensions/mcp/cli.ts`
  - `packages/coding-agent/src/extensions/mcp/config.ts`
  - `packages/coding-agent/src/extensions/mcp/index.ts`
  - `packages/coding-agent/src/index.ts`
  - `packages/coding-agent/src/locations.ts`
  - `packages/coding-agent/src/main.ts`
  - `packages/coding-agent/src/modes/interactive/components/config-selector.ts`
  - `packages/coding-agent/src/package-manager-cli.ts`
  - `packages/coding-agent/src/rpc-entry.ts`
  - `packages/coding-agent/test/agent-dir-arg.test.ts`
  - `packages/coding-agent/test/config-selector.test.ts`
  - `packages/coding-agent/test/config.test.ts`
  - `packages/coding-agent/test/rpc.test.ts`
  - `packages/coding-agent/test/sdk-host-hooks.test.ts`
  - `packages/coding-agent/test/sdk-session-manager.test.ts`
  - `packages/coding-agent/test/session-manager/file-operations.test.ts`
  - `packages/coding-agent/test/settings-manager.test.ts`
  - `packages/coding-agent/test/suite/agent-session-mcp.test.ts`
  - `packages/coding-agent/test/suite/regressions/7497-session-discovery-symlink.test.ts`
  - `packages/coding-agent/vitest.config.ts`
  - `packages/evals/src/docker.ts`
  - `packages/evals/src/harness.ts`
  - `packages/evals/test/harness.test.ts`
- **Reason:** Expose the `pi-agent` identity without displacing `prime-agent`.
  Keep compatible resources in the selected shared agent folder. Route sessions,
  daemon and kernel state, and changelog-notice markers to the private product
  home. Resolve its locations in the fork-owned `locations.ts`. Honor native trust
  before applying project settings in direct and SDK sessions. Do not persist
  early trust decisions during direct session selection. Apply native remember
  choices only once the initial session opens in that project. Do not use shared
  settings to move the transcripts out of the private home. Keep inherited
  location selectors out of eval runs. Docker eval preflight checks the explicitly
  selected auth file, not the shared default. Reject blank, whitespace-only and
  NUL-containing `--agent-dir` arguments before changing the selected agent folder.
  Do not run pi startup migrations against shared or project files. Refuse daemon
  commands before dispatch if the client's resolved locations differ. Resolve the
  daemon socket as one more location (`--socket`, then `PI_AGENT_DAEMON_SOCKET`,
  then the product home), so a client and its daemon pick the same one. Do not let
  a parent kernel select another product's harness state. For #471, executable
  terminal and RPC input reuse the exact startup locations and per-project
  caches when a callback loses its async scope. Only the ordinary Prime CLI,
  coding-agent CLI, and standalone RPC executable opt in via
  `useCliLocationFallback`. An active async location scope wins. The fallback
  is restored when the executable call returns or throws. The config tests
  verify both exits and that a nested SDK session keeps its own locations.
- **Limit:** Programmatic `main()` stays scoped by default. The SDK, daemon
  supervisor, and workers do not install the executable fallback.
- **Kind:** required integration.
- **Removal condition:** Remove the carried path and startup changes when native
  pi provides separate shared configuration and product-state roots, per-location
  and trusted project selection, migration-free and settings-preserving startup,
  equivalent early agent-directory validation, and Docker eval auth preflight
  that honors the selected auth file. Keep the fork's distinct command and runtime prefix while both
  products coexist. Remove the executable fallback when native terminal and
  RPC callbacks retain startup locations without it and SDK scopes still win.

## Change #0: Prime identity

- **Files:**
  - `CARRIED-CHANGES.md`
  - `packages/coding-agent/package.json`
  - `packages/coding-agent/src/config.ts`
  - `packages/coding-agent/src/index.ts`
  - `packages/coding-agent/src/cli/auth-command.ts`
  - `packages/coding-agent/src/extensions/mcp/cli.ts`
  - `packages/coding-agent/src/extensions/mcp/index.ts`
  - `packages/coding-agent/test/auth-login.test.ts`
  - `packages/coding-agent/test/auth-logout.test.ts`
  - `packages/coding-agent/test/config.test.ts`
  - `packages/coding-agent/test/credential-print.test.ts`
  - `packages/coding-agent/test/first-time-setup.test.ts`
  - `packages/coding-agent/test/format-resume-command.test.ts`
  - `packages/coding-agent/test/interactive-mode-bug-report-hint.test.ts`
  - `packages/coding-agent/test/mcp-command.test.ts`
  - `packages/coding-agent/test/mcp-extension.test.ts`
  - `packages/coding-agent/test/mcp-oauth-refresh.test.ts`
  - `packages/coding-agent/test/package-command-paths.test.ts`
  - `packages/coding-agent/test/package-manager.test.ts`
  - `packages/coding-agent/test/program-status-reporter.test.ts`
  - `packages/coding-agent/test/resource-loader.test.ts`
  - `packages/coding-agent/test/rpc.test.ts`
  - `packages/coding-agent/test/session-file-invalid.test.ts`
  - `packages/coding-agent/test/session-manager/file-operations.test.ts`
  - `packages/coding-agent/test/settings-manager-bug.test.ts`
  - `packages/coding-agent/test/settings-manager.test.ts`
  - `packages/coding-agent/test/startup-ui-program-status.test.ts`
  - `packages/coding-agent/test/stdout-cleanliness.test.ts`
  - `packages/coding-agent/test/suite/agent-session-mcp-oauth.test.ts`
  - `packages/coding-agent/test/suite/regressions/2781-skill-collision-precedence.test.ts`
  - `packages/coding-agent/test/suite/regressions/2791-fswatch-error-crash.test.ts`
  - `packages/coding-agent/test/suite/regressions/8337-utf8-bom-parsing.test.ts`
  - `packages/coding-agent/test/suite/regressions/8261-subagent-project-trust.test.ts`
  - `packages/coding-agent/test/utilities.ts`
  - `packages/coding-agent/test/theme-export.test.ts`
  - `packages/coding-agent/test/theme-picker.test.ts`
  - `packages/coding-agent/test/trust-manager.test.ts`
  - `packages/coding-agent/src/main.ts`
  - `packages/coding-agent/test/deleted-cwd.test.ts`
  - `packages/evals/src/harness.ts`
  - `packages/evals/src/docker.ts`
  - `packages/evals/docker/entrypoint.ts`
  - `packages/evals/test/harness.test.ts`
  - `scripts/smoke-test-codemode-binary.mjs`
  - `scripts/profile-coding-agent-node.mjs`
  - `scripts/coding-agent-smoke.mjs`
  - `scripts/agent-dir-env.mjs`: Select the matching agent-folder variable in
    smoke and profiling commands.
- **Reason:** Give the coding agent the Prime name and keep both user and project
  configuration in `.prime/agent`. The Stage 2c rebrand entry above supersedes this
  entry's original product name and `PRIME_AGENT_*` location names. Normalize the product name for environment
  variables and export the identity names for integrations. Tests follow the
  configured folders, variable names and product-name text. Credential test helpers
  resolve their folder through `getAgentDir()`. Test-only config mocks retain pi's
  official setup, OAuth and managed-update branch coverage; separate rows assert
  Prime's existing setup and OAuth safeguards. The managed npm fixture creates the
  executable from the real package bin manifest (`pi`), not from `APP_NAME`.
  These test mocks change no production setup, OAuth or managed-update code. Identity regression
  rows use exact variable names to check the public contract, including the old
  name's absence of effect. The eval harness, container bootstrap and smoke/profile
  scripts follow the configured identity too. Plain-Node scripts derive the same
  variable name from the tested manifest through the fork-only
  `scripts/agent-dir-env.mjs`; the profiler keeps its non-isolated default.
- **Credential removal fix:** The harness captures the container
  marker and host path before environment isolation. It removes a credential only
  for a marked container whose path is the entrypoint's bootstrap copy destination
  and whose sandbox IDs are configured. A host run with sandbox IDs alone never
  removes its source file. Source, bootstrap copy and session folder stay distinct.
  This part could go to pi as a separate fix. Remove it when pi adopts the same
  marker-bound removal condition.
- **CLI folder check:** Refuse before auth dispatch, settings or migrations when the
  project configuration folder resolves to the user agent folder, including case-only
  aliases and symlinks of existing folders, and existing symlink ancestors of
  not-yet-created folders. Startup session
  selection also applies the check before `--name` or runtime setup. The runtime
  factory repeats the check before loading the selected cwd as a project. The
  comparison uses the configured agent folder, including an agent-dir override.
  SDK callers passing their own cwd and agent folder are not covered.
- **Recorded in-session limit:** Switching to a session whose project configuration
  folder resolves to the user agent folder refuses after the current session is
  torn down. Interactive `/resume` and `/import` report a fatal runtime error,
  record it as a crash report and exit. RPC `switch_session` is left with a disposed
  session. A print-mode extension command calling `ctx.switchSession` reports an
  extension error but still finishes with exit code 0 after teardown. `/import`
  also leaves its copied session file behind. None of these paths reads or writes
  the user agent folder as project configuration. A check before teardown in
  `packages/coding-agent/src/core/agent-session-runtime.ts` would remove this limit.
  It is not carried, to keep the guard in `packages/coding-agent/src/main.ts`.
- **Recorded exceptions and stage-2 limits:** Stage 2 is the follow-up change that
  finishes the identity rename on `next`.
  - The startup check misses a case-only alias of a not-yet-created folder on a
    case-insensitive volume, and a dangling symlink at the project folder. Auth,
    package, config and MCP commands, migrations and settings can run before the
    later session-selection check. Once the session manager creates the folder,
    session selection refuses before loading it as project configuration. Stage 2
    must harden comparisons for these missing paths.
  - These tests use no `.pi` configuration paths, with two exceptions. Display-only
    exception: `.pi` paths in
    `test/interactive-mode-status.test.ts` and
    `test/tool-execution-component.test.ts` are supplied display text, not config
    discovery paths. These fixtures do not access those paths.
  - Caller-supplied tilde-expansion exception to that rule:
    `test/skills.test.ts:375-389` passes explicit `~/.pi/agent/skills` paths to
    compare tilde expansion with the absolute path. It accesses that caller-supplied
    path, not config-folder resolution; checks use a disposable `HOME`.
  - Test-only official-distribution mocks deliberately supply `pi` and `.pi` to
    exercise pi's guarded branches. Prime behavior has separate assertions.
  - Managed self-update is not reachable for Prime on `next` with
    the current package manifest: verification looks for `prime-agent`, the real
    bin is `pi`, and the managed marker/release service still names pi.dev. The
    managed-update rows exercise pi's official identity, not a fictional Prime
    install. Stage 2 must resolve this before use.
  - Help/UI still shows the extra `agent` segment, producing
    `~/.prime/agent/agent`, in strings that contain `~/${CONFIG_DIR_NAME}/agent`:
    the `--export` example and the agent-dir variable line in `src/cli/args.ts`,
    the global settings help in `src/package-manager-cli.ts`, the MCP help in
    `src/extensions/mcp/cli.ts` and the settings path in
    `src/modes/interactive/components/config-selector.ts`.
  - Comments and docs still say `--agent-dir` sets `PI_CODING_AGENT_DIR` and the
    default is `~/.pi/agent`: the `getAgentDir()` comments in `src/config.ts`,
    `src/cli/agent-dir-arg.ts`, `docs/cli.md`, `docs/environment-variables.md`
    and `docs/terminal-setup.md`. Stage 2 owns those corrections.
  - MCP empty-state hints and auth credential help now use the configured folders.
    Docs that name `PI_` variables still describe pi; stage 2 owns those corrections.
  - Known unconverted identity consumers remain follow-ups for stage 2:
    `.github/workflows/issue-analysis.yml`, `apps/p2`,
    `scripts/cost.ts`, `scripts/stats.ts`, `scripts/tool-stats.ts`,
    `scripts/session-transcripts.ts`, `scripts/edit-tool-stats.mjs`,
    `scripts/read-tool-stats.mjs`, `scripts/session-context-stats.mjs` and
    `packages/evals/evals/prompt-templates.docs.eval.ts`.
  - Docker evals now select `~/.prime/agent/auth.json` by default and bind-mount it
    read-only, as pi's Docker design does. Stage 1 runs no Docker or paid eval.
  - Without `piConfig`, the folder fallback is `~/.pi` on this branch, not
    fork/main's `~/.prime/agent`. `next` always ships `piConfig`; changing that
    fallback was not carried in this change.
- **Follow-only rows:** Paths below are relative to `packages/coding-agent/test`
  except the eval harness. The assertions keep their earlier behavior.
  - `auth-login.test.ts`: The shared usage string reads `APP_NAME` for the argument-validation rows.
    - `requires an interactive terminal after checking the arguments`
    - `signs in with an account in the browser without asking for a method`
    - `lists several other sign-in methods`
    - `reports providers configured outside pi`
    - `Ctrl+C during the catalog refresh skips it and keeps the login`
  - `auth-logout.test.ts`: Uses `APP_NAME`.
    - `requires exactly one provider`
  - `credential-print.test.ts`: Uses `APP_NAME`.
    - `reports unknown auth options like package commands`
  - `first-time-setup.test.ts`: The existing `shouldRunFirstTimeSetup` rows use official-distribution config through a test-only mock. The separate Prime row is behavior coverage.
  - `format-resume-command.test.ts`: Uses `ENV_AGENT_DIR`, `getAgentDir()`.
    - `leaves out an agent dir that names the default one` — sets `ENV_AGENT_DIR` from `getAgentDir()` after clearing the override.
  - `interactive-mode-bug-report-hint.test.ts`: Uses `APP_NAME`.
    - `identifies extensions with frames in a crash stack`
  - `mcp-command.test.ts`: Uses `APP_NAME`, `CONFIG_DIR_NAME`.
    - `sends the token of the provider named by auth.provider`
    - `adds HTTP servers and keeps other content of the file`
    - `adds and removes project servers`
  - `mcp-extension.test.ts`: Shared MCP config fixtures use `CONFIG_DIR_NAME` for project `mcp.json`.
    - `lets project entries override enabled and exposure of global servers`
    - `reads and edits mcp.json files that start with a UTF-8 BOM`
  - `mcp-oauth-refresh.test.ts`: Existing OAuth refresh and client registration rows use the official-distribution config mock. The separate Prime dynamic registration row is behavior coverage.
  - `package-command-paths.test.ts`: The shared managed-update fixture keeps pi’s official identity under a test-only mock and uses the manifest’s actual `bin` key. The project and command rows use `CONFIG_DIR_NAME` and `APP_NAME` respectively.
    - `skips untrusted project package settings`
    - `uses remembered project trust for list`
    - `overrides remembered trust for list with --no-approve`
    - `approves project trust for list with --approve`
    - `uses default project trust for list`
    - `uses project_trust extensions for package commands`
    - `does not prompt or ask extensions for project trust during update`
    - `uses saved project trust during update`
    - `lets trust.json override default project trust`
    - `blocks local package changes when project is untrusted`
    - `allows local package install to initialize fresh project settings`
    - `shows install subcommand help`
    - `warns about a stale provider login during update --models and keeps the refresh successful`
    - `shows a friendly error for unknown install options`
    - `shows a friendly error for missing install source`
    - `allows explicit self-update checks when automatic version checks are disabled`
    - `updates installer-managed Pi through a staged immutable release`
    - `rejects a concurrent managed update`
    - `rejects forced managed reinstalls`
    - `runs PI_SELF_UPDATE_COMMAND instead of the managed update and the selfUpdateCommand setting`
    - `runs the global selfUpdateCommand setting only when a newer release exists`
    - `warns when the pi on PATH does not report the new version`
    - `keeps the managed release active when its update fails`
    - `keeps npm self-updates non-managed when the managed environment is inherited`
    - `uses the current package name when the update check omits packageName`
    - `prints a pnpm metadata hint when self-update fails`
    - `fails self-update when renamed npm package installation fails`
  - `package-manager.test.ts`: Uses `CONFIG_DIR_NAME`.
    - `should resolve project paths relative to .pi`
    - `should resolve symlinked user and project resources once`
    - `should auto-discover project prompts with overrides`
    - `should use the project .pi dir as baseDir for project .pi skills`
    - `should keep ~/.agents/skills user-scoped when cwd is under home in a non-git directory`
    - `should not apply parent .gitignore to .pi auto-discovery`
    - `should update git package dependencies without auto-installing peers`
    - `should disable peer installation through wrapped pnpm when updating git dependencies`
    - `should store project local packages relative to .pi settings base`
    - `should resolve autoload-disabled package entries as positive-only without a global package`
    - `should update npm range packages using the configured spec`
    - `should skip project npm update when installed version matches latest`
    - `should skip npm updates when the installed version is newer than the registry version`
    - `should batch npm updates per scope and run git updates in parallel while skipping pinned npm and current packages`
    - `should not install or check autoload-disabled project deltas over user packages`
    - `should update autoload-disabled project packages without a user package`
    - `should not run npm view during resolve for installed unpinned packages`
    - `should reinstall pinned npm packages when installed version does not match`
    - `should report updates for installed unpinned npm packages`
    - `should not report npm updates when the installed version is newer than the registry version`
    - `should skip pinned packages when checking for updates`
  - `program-status-reporter.test.ts`: Uses `APP_NAME`.
    - `reports idle, working during a run, and done once it settles`
  - `resource-loader.test.ts`: Uses `APP_NAME`, `CONFIG_DIR_NAME`.
    - `should not treat a project manifest as the owner of a project extension`
    - `should warn and keep loading when a configured package cannot be installed`
    - `should point temporary extension sources at the source instead of pi remove`
    - `should point project extension packages at pi remove --local`
    - `should prefer project resources over user on name collisions`
    - `should load symlinked user and project extensions once`
    - `should load user extensions before trust and reuse them after trust resolves`
    - `should keep both extensions loaded when command names collide`
    - `should discover SYSTEM.md from cwd/.pi`
    - `should skip project resources that require trust when project is not trusted`
    - `should discover APPEND_SYSTEM.md`
    - `exposes discovered project SYSTEM.md as the system prompt source`
    - `exposes discovered APPEND_SYSTEM.md as an append system prompt source`
    - `should skip disabledBuiltinExtensions even when settings or -e enable them`
    - `should load built-in extensions after file extensions with and without trust resolution`
    - `should apply project built-in extension overrides after trust resolves`
  - `rpc.test.ts`: All 18 existing RPC rows pass the child agent override through `ENV_AGENT_DIR`. These live-provider rows require credentials and were skipped by their unchanged upstream gate in the isolated suite. The offline RPC profiler probe verifies the child env binding.
    - `should get state`
    - `should save messages to session file`
    - `should handle manual compaction`
    - `should execute bash command`
    - `should add bash output to context`
    - `should include bash output in LLM context`
    - `should set and get thinking level`
    - `should cycle thinking level`
    - `should get available thinking levels`
    - `should get available models`
    - `should get session stats`
    - `should create new session`
    - `should export to HTML`
    - `should get last assistant text`
    - `should get session entries with since cursor`
    - `should get session tree`
    - `should retain pre-compaction entries in get_entries`
    - `should set and get session name`
  - `session-file-invalid.test.ts`: Uses `APP_NAME`.
    - `prints a friendly error and preserves non-session file content`
  - `session-manager/file-operations.test.ts`: Uses `APP_NAME`.
    - `throws and preserves non-empty file without valid header`
    - `throws and preserves non-session JSONL files`
  - `settings-manager-bug.test.ts`: Shared project folder creation uses `CONFIG_DIR_NAME`.
    - `should preserve external project settings changes when updating unrelated project field`
    - `should let in-memory project changes override external changes for the same project field`
  - `settings-manager.test.ts`: Shared project folder creation and row fixtures use `CONFIG_DIR_NAME`.
    - `creates one global device ID and reuses it in later processes`
    - `writes only the toggled notice to global settings` — seeds project settings under `CONFIG_DIR_NAME`.
    - `should collect and clear load errors via drainErrors`
    - `should skip project settings when project is not trusted`
    - `should reload project settings after trust changes to true`
    - `should fail project settings writes when project is not trusted`
    - `should read default project trust from global settings only`
    - `should not create .pi folder when only reading project settings`
    - `should create .pi folder when writing project settings`
    - `should use merged global and project settings`
    - `defaults to idle and ignores project settings`
    - `loads global defaults and lets project settings replace them`
    - `layers project modifiers on top of the global selection`
    - `applies project modifiers to the built-in defaults without a global setting`
    - `should return project sessionDir, overriding global`
  - `startup-ui-program-status.test.ts`: Uses `APP_NAME`, `CONFIG_DIR_NAME`.
    - `reports a selector as blocked on the first line of its title until it is answered` — expects `app: APP_NAME`.
    - `reports a project trust confirm as a permission request` — expects `app: APP_NAME`.
    - `reports the project trust prompt as a permission request` — seeds settings under `CONFIG_DIR_NAME` and expects `app: APP_NAME`.
    - `reports the kind an extension passes to a project trust select` — expects `app: APP_NAME`.
    - `reports first-time setup as a permission request` — expects `app: APP_NAME`.
    - `reports an input as blocked on its title` — expects `app: APP_NAME`.
  - `stdout-cleanliness.test.ts`: Both rows’ CLI fixture uses `CONFIG_DIR_NAME` for project configuration.
    - `prints plain --help to stdout when stdout is redirected`
    - `keeps stdout empty for --mode json --help while routing trusted startup chatter to stderr`
  - `suite/agent-session-mcp-oauth.test.ts`: Uses `APP_NAME`.
    - `registers with the configured client name`
  - `suite/regressions/2781-skill-collision-precedence.test.ts`: The four collision precedence rows use `CONFIG_DIR_NAME` for project skills and settings.
    - `user auto-discovered skill should override package skill with same name`
    - `project auto-discovered skill should override package skill with same name`
    - `project skill should override user skill which should override package skill`
    - `collision diagnostics should report package skill as loser when user skill wins`
  - `suite/regressions/2791-fswatch-error-crash.test.ts`: Uses `ENV_AGENT_DIR`.
    - `process should survive an error event on the theme FSWatcher`
  - `suite/regressions/8261-subagent-project-trust.test.ts`: Both trust rows build their agents fixture with `CONFIG_DIR_NAME` and use it in the public API mock.
    - `skips per-call confirmation for trusted projects`
    - `keeps confirmation for untrusted interactive projects`
  - `suite/regressions/8337-utf8-bom-parsing.test.ts`: Uses `CONFIG_DIR_NAME`.
    - `loads frontmatter and settings with a leading BOM`
  - `theme-export.test.ts`: The three export rows set `ENV_AGENT_DIR` and place theme fixtures under `getAgentDir()`.
    - `resolves export variable references using the same syntax as colors`
    - `converts OKHSL export colors to hex because CSS does not support them`
    - `resolves recursive vars and converts 256-color export values to hex`
  - `theme-picker.test.ts`: The custom theme row sets `ENV_AGENT_DIR` in shared setup and uses `getAgentDir()` to find themes.
    - `uses custom theme content names instead of file names`
  - `trust-manager.test.ts`: Uses `CONFIG_DIR_NAME`.
    - `detects trust-requiring project resources`
  - `utilities.ts`: Shared test credential and fixture paths follow `getAgentDir()`.
  - `packages/evals/test/harness.test.ts`: The environment isolation row checks `ENV_AGENT_DIR`.
    - `removes runner metadata and restores the process environment`
- **Kind:** intentional difference
- **Removal condition:** Remove when pi offers separate product-identity and folder
  settings that preserve both Prime configuration folders and normalized names.

## Fork development rules

- **Files:** `AGENTS.md`; fork release notes in `packages/*/.changes/*.md`.
- **Reason:** Keep the fork's Testing Policy, seven-day dependency age with the
  approved exemptions, per-package `.changes` fragments and no-autonomous-merge
  rule alongside pi's current development instructions. Use pi's pinned model
  catalog for local and CI checks. Delete pi's rule to put
  the issue number in a comment next to a regression test; the fork rule puts it
  in the test name.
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

## Unix env daemon child termination

- **Files:** `packages/env/daemon/src/sys/unix.rs`, `packages/env/daemon/src/exec.rs` (tests only)
- **Reason:** Refuse commands that cannot start a new Unix session. If group
  delivery fails, scan the session without signaling a bare PID that may have
  been reused. Keep pi's session-wide kill. Exec reaps its child at exit and
  may still kill during output grace or daemon shutdown. After the reap, once
  the child's group and session are empty, a late kill may reach a group or
  session that reused the ID. The tests cover both fixes and preserve exec's
  late kill and normal exit behavior.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi checks `setsid` and drops the bare-PID
  fallback while preserving the session scan.

## Literal extension-registered headers

- **Files:**
  - `packages/coding-agent/src/core/provider-composer.ts`
  - `packages/coding-agent/src/core/resolve-config-value.ts`
  - `packages/coding-agent/test/model-runtime-auth-options.test.ts`
  - `packages/coding-agent/test/provider-composer.test.ts`
  - `packages/coding-agent/docs/custom-provider.md`
  - `packages/coding-agent/docs/extensions.md`
- **Reason:** Send provider and model header values from extension registrations
  as written. Provider and model headers from `models.json` still resolve
  environment and command references, and MCP server headers that extensions
  register keep their resolution. The changed upstream row, “resolves configured auth from
  request-scoped environment overrides,” follows this rule by getting its header
  from `models.json`. Its API key still comes from the extension registration.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi sends extension-registered provider and
  model headers literally and still resolves references in configured headers.

## Git package checkout boundaries (fork #91)

- **Files:** `packages/coding-agent/src/core/package-manager.ts`,
  `packages/coding-agent/test/package-manager.test.ts`,
  `packages/coding-agent/test/git-update.test.ts`
- **Reason:** Carry fork #91 (`845596f927`) onto pi v1.9.0. Refuse Git package
  operations on an enclosing or external checkout. Keep unowned folders in
  place, remove only the link for a symlinked package folder, and keep refs
  separate from Git options and paths. For fork #252, check Git package
  destinations, parents and sidecars against the canonical install root before
  writing or running Git. A root reached through a symlink still works. Keep the
  cached checkout when a temporary refresh fails after the containment checks; a
  containment refusal still fails.
- **Existing tests:** The two existing-checkout install rows now answer the
  ownership probe and expect `--` on reset. The update rows for npm peer settings,
  missing dependencies, cleaning failure and wrapped pnpm now answer the
  ownership probe. In `git-update.test.ts`, “should refresh cached temporary git
  sources when resolving” only gains an ownership-probe answer. Its fetch and
  fresh-file assertions, and all other existing assertions, stay the same.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi enforces the same checkout ownership,
  pre-write destination containment, refresh refusal, Git ref and symlink-removal rules.

## Prime Python thin slice

- **Files:** `package.json`, `package-lock.json`, `.github/workflows/fork-ci.yml`
- **Reason:** Build the private `packages/prime` workspace after pi's packages in
  both build chains. Record its workspace in the npm lockfile and sync the kernel
  runtime before tests.
- **Kind:** required integration
- **Removal condition:** Remove when Prime no longer uses a separate workspace
  package, or pi's native workspace build and tests discover it without these root changes.

## Blank Responses completion arguments (peterkc/prime-agent#234)

- **Files:**
  - `packages/ai/src/api/openai-responses-shared.ts`
  - `packages/ai/test/openai-responses-partial-json-cleanup.test.ts`
- **Reason:** A Responses completion event can carry empty or whitespace-only tool
  arguments, which replaced the streamed arguments and left the tool call without
  them.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when upstream pi ignores blank completion
  arguments for streamed Responses tool calls.

## HTTP dispatcher SDK export

- **Files:** `packages/coding-agent/src/index.ts`
- **Reason:** Let Prime configure pi's HTTP dispatcher before calling `main`,
  including credential commands that run before `main` configures its dispatcher.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi exports the same function or exposes
  equivalent CLI setup through its SDK.

## Prime runtime setup for local tests

- **Files:** `test.sh`
- **Reason:** Check that the Prime runtime is usable before running the workspace
  tests. If it is not, stop and tell the developer how to sync it with Python 3.14.
- **Kind:** required integration
- **Removal condition:** Remove when the workspace test command prepares the
  locked Prime runtime before running its suite.

## Host input controller

- **Files** (line counts against pi `v1.9.0` at `1a6ac0bd`):
  - `packages/coding-agent/.changes/s2c-attach.md`
  - `packages/coding-agent/src/core/agent-session-runtime.ts`: The input hook suspends input on teardown; the storage hook refuses replacement before any writes.
  - `packages/coding-agent/src/core/agent-session.ts`: Offer model input to the host, share prepared user outcomes, and reject unwritten hosted input invalidated by a user stop. Recheck the current model and auth before starting a hosted run (#251). Record each refused hosted trigger and its error, with the session's own model, without starting a run. A user prompt recovered on reopen is checked at run start, so its refusal is recorded too. After a user stop, do not run commands sent before it, and do not emit `message_end` or `before_agent_start` for stopped input. Preserve upstream #12708 native prompt race guards.
  - `packages/coding-agent/src/core/input-controller.ts` (81 added + 0 deleted = 81): New fork-only file. Define the controller, session port, ticket and prompt preparation callback.
  - `packages/coding-agent/src/index.ts`: Export the host controller.
  - `packages/coding-agent/test/suite/agent-session-queue.test.ts` (2221 added + 2 deleted = 2223): Check admission, run-start revalidation, delivery order, cancellation and idle behavior with a host controller.
  - `packages/coding-agent/test/suite/harness.ts` (3 added + 0 deleted = 3): Allow queue tests to install a controller.
  - `packages/coding-agent/test/suite/input-controller-host.ts` (388 added + 0 deleted = 388): New fork-only test fixture. Exercise host policy with a real session.
  - `packages/coding-agent/test/rpc-prompt-response-semantics.test.ts` (77 added + 0 deleted = 77): Check intercepted input and the order of the started RPC response.
- **Reason:** Let a host schedule session input without copying pi's run loop.
  The session reports delivery after append. The append is durable only for a
  session opened from a backend-written file.

  Prompts from the attached terminal reach input hooks as interactive input (#505).
  During settlement, callers that name a client source (interactive or RPC)
  and request a prompt disposition still receive a late refusal. Other
  callers return early so an awaited hook can finish.
- **Kind:** upstreamable hook
- **Removal condition:** Remove the controller hook when Pi offers equivalent
  SDK controls for prepared input, run-start model and auth checks, and
  cancelling delivery before append. See [Hosted daemon and attached window](#hosted-daemon-and-attached-window)
  for the terminal and dialog interfaces.

## Host storage backend

- **Files** (line counts against pi `v1.9.0` at `1a6ac0bd`):
  - `packages/coding-agent/src/core/agent-session-runtime.ts`: The input hook suspends input on teardown; the storage hook refuses replacement before any writes.
  - `packages/coding-agent/src/core/sdk.ts`: Pass host input and storage into the session without creating its session directory.
  - `packages/coding-agent/src/core/session-manager.ts`: Route persistent operations and entry IDs through the optional backend while preserving upstream #12702 lazy native directory creation.
  - `packages/coding-agent/src/index.ts`: Export the host storage-backend API.
  - `packages/coding-agent/test/fixtures/host-storage-backend.ts` (358 added + 0 deleted = 358): New fork-only test fixture. Supply file-backed and virtual storage hosts.
  - `packages/coding-agent/test/sdk-host-hooks.test.ts` (94 added + 0 deleted = 94): Check SDK hook routing, directory creation and side-effect-free refusal of replacement.
  - `packages/coding-agent/test/session-manager/header-fields.test.ts` (26 added + 0 deleted = 26): Check host header fields and bytes after open and reopen.
  - `packages/coding-agent/test/session-manager/storage-backend.test.ts`: Exercise ordered state, refusals, crash recovery, ID allocation and the integrated storage trace.
- **Reason:** Let a host persist sessions and own crash recovery without copying pi's session manager.
- **Directory assumptions (plan 2c input):** Upstream v1.9.0 (#12702) separates `customSessionDir` from the cwd's default directory and defers native `mkdirSync` until first write. Hosted `SessionManager.open` retains the session file's parent directory when no explicit `sessionDir` is supplied, and the constructor still calls `storage.prepareDirectory(this.sessionDir)` eagerly for hosted sessions while performing no native `mkdirSync`. Any custom-directory redesign for hosted sessions belongs in plan 2c.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi offers an equivalent per-session storage backend and safe runtime replacement.

## Radius sign-up, visibility, and Google AI Ultra omission

- **Files** (line counts against pi `v1.9.0` at `1a6ac0bd`):
  - `packages/coding-agent/docs/subscriptions.md` (1 added + 19 deleted = 20): Remove the Google AI Ultra row from the Supported subscriptions table and replace its sign-in section with a concise note explaining that Prime omits pi's Google AI Ultra provider because pi's Google OAuth client is approved for pi only.
  - `packages/coding-agent/src/cli/auth-login.ts` (3 added + 23 deleted = 26): Allow first-time CLI login by Radius id without changing MCP configuration.
  - `packages/coding-agent/src/core/model-runtime.ts`: Offer Radius only for a credential, an environment key, or a models.json entry; omit pi's `googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT)` registration and unused import (D3) while leaving `@earendil-works/pi-ai`'s reusable provider factory unchanged.
  - `packages/coding-agent/test/auth-login.test.ts` (12 added + 57 deleted = 69): Remove tests for the automatic MCP setup that Prime no longer performs and follow `APP_NAME`.
  - `packages/coding-agent/test/auth-logout.test.ts` (4 added + 3 deleted = 7): Use a default provider to test logout without a stored credential and follow `APP_NAME`.
  - `packages/coding-agent/test/radius-hidden.test.ts` (175 added + 0 deleted = 175): New fork-only file. Verify Radius login, visibility, recovery, interactive MCP planning, and Google AI Ultra absence and pre-OAuth login refusal.
- **Reason:** Keep Radius and its MCP server opt-in, and do not register pi's Google AI Ultra OAuth client because it is approved by Google for pi only.
- **Kind:** required integration (Radius) / intentional difference (Google AI Ultra omission)
- **Removal condition:** Remove the Radius difference when pi leaves MCP configuration unchanged after CLI login and offers Radius only when explicitly configured. Remove the Google AI Ultra omission only if Prime registers its own Google-approved OAuth client or pi removes the built-in client registration.

## Claude safeguard block is final

- **Files:**
  - `packages/ai/src/utils/retry.ts`
  - `packages/ai/src/utils/provider-retry.ts`
  - `packages/ai/test/retry.test.ts`
  - `packages/ai/test/provider-retry.test.ts`
  - `packages/ai/test/anthropic-sse-parsing.test.ts`
- **Reason:** Claude can report a safeguard block as a server, rate-limit or
  overload error. A retry does not clear it. Neither the provider-request retry
  nor the assistant-turn retry repeats an error with fork `main`'s exact phrase.
  Unlike fork `main`, where a structured rate-limit or overload type is judged
  first, the phrase wins over that type, the HTTP status and `x-should-retry`.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when upstream pi treats a Claude safeguard block
  as final for both HTTP and stream errors.

## Python MCP SDK exports

- **Files:**
  - `packages/coding-agent/src/index.ts`: Export MCP configuration and OAuth APIs.
- **Reason:** Let Prime resolve MCP configurations and refresh endpoint-bound OAuth through pi's store.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi exports the same APIs.

## Scoped pi v1.9.0 integration policy-base selector (FR-9)

- **Files:**
  - `scripts/fork-policy-base.mjs` (fork-only): Pin the immutable upstream pi release commit (`PINNED_UPSTREAM_TAG`, currently `1a6ac0bd5f435e21e35f1f9314ac24765664820d`), export shared Git helpers, and resolve the pinned commit as the effective comparison base when checking the scoped two-parent integration merge (committed in `ordinaryBase..HEAD` or in progress via `MERGE_HEAD`).
  - `scripts/fork-policy-base.test.mjs` (fork-only): Real-script fixture suite covering pending merge, committed merge, GitHub PR merge checkout, post-merge `next` push, later ordinary PR, normal non-merge PR, unrelated merge, non-compliant new fork test rejection, and ambiguous/corrupt history failures.
  - `scripts/check-test-policy.mjs` (fork-only) and `scripts/check-test-policy.test.mjs` (fork-only): Use the shared policy-base selector.
  - `scripts/fork-pr-check.mjs` (fork-only): Use the shared policy-base selector for line counts and seeded test selection.
  - `scripts/check-carried-changes.mjs` (fork-only) and `scripts/check-carried-changes.test.mjs` (fork-only): Read `PINNED_UPSTREAM_TAG` and the shared Git helpers to warn on unrecorded changes to pi-owned files and skip upstream integration PRs that bump the pin.
- **Reason:** Keep fork policy scripts focused on fork-side changes during upstream integration merges without weakening rules, and keep one permanent record of the upstream pi commit that `next` is based on for the `CARRIED-CHANGES.md` check. Every upstream integration PR must bump `PINNED_UPSTREAM_TAG` to the new pi commit.
- **Kind:** required integration
- **Removal condition:** Keep `scripts/fork-policy-base.mjs` and `PINNED_UPSTREAM_TAG` as long as `next` tracks upstream pi and runs `scripts/check-carried-changes.mjs`; only the v1.9.0-specific merge selector in `resolvePolicyBase` may be retired or generalized when no longer needed.

## Private tracker IDs in test titles

- **Files:** `scripts/check-test-policy.mjs`, `scripts/check-test-policy.test.mjs`.
- **Reason:** Reject private tracker references introduced in test titles before
  they can enter the public repository. Tests check detection and reporting.
- **Kind:** intentional difference
- **Removal condition:** Remove the rule and its tests only when an enforced
  replacement rejects the same references at or before the repository check.
  Retiring the upstream comparison-base selector does not retire this rule.

## Cotal message transport

- **Files:** `package-lock.json` (2527 added + 9 deleted = 2536 against pi `v1.9.0` at `1a6ac0bd`). Regenerated once from the exact `v1.9.0` tag lock after 2026-12-17 under the seven-day cooldown (`npm install --package-lock-only --ignore-scripts`, no plan 2b D22 exemption) with `@cotal-ai/core@0.202.8`, `cotal-ai@0.202.8`, `fast-check@4.11.0`, and all `@earendil-works/pi-*` workspace links at `1.9.0`.
- **Reason:** Pin the Cotal client and the test-only Cotal CLI with bundled broker, plus `packages/prime` test dependencies.
- **Historical 0.202.8 upgrade note (plan 2b):** When Cotal `0.202.8` was originally added on `2026-12-10`, plan 2b D22 temporarily exempted its 12 packages from the 7-day cooldown. For the `v1.9.0` move on `2026-12-18`, all Cotal `0.202.8` packages and newly resolved transitive versions were already older than 7 days, so no D22 exemption was used.
- **Kind:** required integration
- **Removal condition:** Remove when Prime no longer uses the Cotal client or test broker.
- **Delivery renewal:** `packages/prime/src/daemon/cotal.ts` catches and reports renewal errors while Cotal reconnects. `packages/prime/test/daemon/cotal.test.ts` checks that only persistence confirmation triggers acknowledgment. Remove the catch when Cotal guarantees that `working()` cannot throw during a connection loss or consumer rebind.
- **Prime runtime:** The Python peer list reports enrolled addresses, not
  liveness. Discovery and sending both require matching directory, enrollment,
  principal and private marker records for external agy peers. `notify` needs
  an owned and enrolled root in the chosen daemon. The roster, mesh session and
  published address must agree on `gate-watcher` before sending and again before
  publication. An ID-only row does not qualify. `notify` reports storage, not
  delivery, and does not resend when storage is uncertain. Retire
  these fork-only paths when the daemon and Cotal provide equivalent discovery,
  recipient verification and notification receipts without borrowing a sender.

## Chord watcher test races

- **Files:** `packages/chord/test/node/plugins/watcher.test.ts`
- **Reason:** Fix two races in pi v1.9.0's Chord tests. Keep native file events
  out of two rows that assert on explicit marks. No runtime code changes.
- **Kind:** intentional difference
- **Removal condition:** Remove when `next` moves to a pi release whose Chord
  tests replace these rows, as upstream `main` did in `9f793c0398`.

## Footer reftable test isolation (peterkc/prime-agent#319)

- **Files:** `packages/coding-agent/test/footer-data-provider.test.ts`
- **Reason:** Close the test's `HEAD` watcher before the reftable write. A late `HEAD` event from
  setup could satisfy the test without a reftable change, and macOS sometimes dropped the event
  for that write.
- **Kind:** intentional difference
- **Removal condition:** Drop this carry when pi's test fails with its reftable callbacks disabled
  and no longer misses that event on macOS.

## Automatic compaction cutoff (#372)

- **Files:**
  - `packages/agent/src/agent-loop.ts` applies the fork request policy after
    context hooks and conversion. Its `@internal` package export
    `withProjectedRequestPolicy` associates the policy with a request update.
    The base steering poll stays in place. When the cutoff is pending,
    `packages/coding-agent/src/core/agent-session.ts` marks the next-turn
    snapshot with the non-enumerable own property
    `Symbol.for("prime.compactionCutoff.pending")`. Preserve the snapshot itself;
    a spread copy drops the marker. Only if aborted at the poll do
    `packages/agent/src/agent.ts` and `packages/agent/src/steering-reservation.ts`
    reserve its current batch. Refusal leaves it queued. If allowed, only that
    batch is emitted after request preparation and before the aborted reply.
  - `packages/coding-agent/src/core/agent-session.ts` observes threshold progress
    in the shared model-aware projection and keeps new input by session entry.
    Only request projection records a refusal. While held, extension input stays
    in context. Admission of user input or eligible native input ends the hold.
    If that queued input is withdrawn, the hold applies again unless a separate
    eligible run is starting. A held-context flush accounts for local input
    preparation before settling. Count a
    successful threshold epoch before notifying `session_compact` handlers.
    Only threshold compactions count. Overflow recovery keeps its separate
    one-retry guard. A refusal ends an active retry as unsuccessful. A refused
    request can emit `turn_start` without `turn_end` and still runs context
    hooks once. Pending `nextTurn` notes never trigger a run.
  - `packages/coding-agent/src/core/compaction/compaction.ts` keeps the newest
    admitted input batch together when selecting an automatic cut.
  - `packages/coding-agent/src/core/extensions/types.ts` and
    `packages/coding-agent/docs/extensions.md` describe the cutoff behavior:
    extension-forwarded input, including from commands, stays in context
    without restarting the stopped chain. A run started by a command shares the
    earlier count of consecutive compactions without progress. Text the user
    enters, including a skill or template expanded by the session, resets the
    count on delivery.
  - `packages/coding-agent/docs/compaction.md` describes the three-compaction
    cutoff and explains which compactions count and what events a refusal emits.
  - `packages/coding-agent/docs/sdk.md` explains the `steer` and `followUp`
    dispositions for new and already queued extension input at the cutoff.
  - `packages/coding-agent/src/modes/print-mode.ts` sends the cutoff notice to
    stderr in text mode.
  - `packages/agent/test/agent-loop.test.ts`,
    `packages/coding-agent/test/print-mode.test.ts`, and
    `packages/coding-agent/test/suite/agent-session-compaction.test.ts` cover the carry.
  - `packages/prime/test/daemon/compaction-fixture.ts` supports hosted cutoff tests.
- **Reason:** Stop an automatic compaction and reread loop without ending the
  user's ability to send a new prompt or deliver already queued input.
- **Limit:** Extension or SDK code that keeps resending, replays
  message objects, continues from handlers or writes directly into Agent queues
  after a refusal can keep refused runs going or buy another compaction budget.
- **Kind:** intentional difference
- **Removal condition:** Remove when pi ships an equivalent automatic
  compaction cycle cap and preserves admitted user and native daemon inputs
  at the cutoff without treating live extension messages as new work.

## Requested compaction in hosted sessions

- **Files:** `packages/coding-agent/src/core/agent-session.ts`,
  `packages/coding-agent/test/suite/agent-session-requested-compaction.test.ts`,
  `packages/prime/runtime/src/compact/__init__.py`,
  `packages/prime/src/ipython.ts` and
  `packages/prime/test/daemon/hosted-compaction.test.ts`.
- **Reason:** Let a hosted agent request compaction during an active turn without
  interrupting a tool or provider call. Use pi's native compaction path at a turn
  boundary, preserve the current input, and pass optional instructions to the
  summary. Drop an unconsumed request on cancellation, an aborted provider
  response, run settlement, or disposal. Keep ordinary automatic compaction and
  overflow recovery behavior for callers that do not request compaction.
- **Prime runtime:** Hosted Python loads `compact.run()` and `compact.status()`
  only from its installed runtime. Hosted startup reserves `compact`: it
  replaces any saved value with the installed module or removes the name if the
  module is absent. Native sessions keep user variables named `compact`. The
  host keeps one model-visible harness digest. A complete digest stays cached
  until successful compaction or session reopen. A read failure leaves the
  other scope visible and the host reads both scopes again on the next request.
  Updating the digest does not alter the saved transcript or reset Python variables.
- **Kind:** upstreamable hook.
- **Removal condition:** Remove the pi changes when pi exposes an equivalent
  hosted request and pending status, processes the request at a safe turn
  boundary, and clears it on abort or teardown. Retire the fork-only runtime
  wiring and its tests only when the hosted Python runtime provides equivalent
  compaction control and the same stable digest and refresh behavior.

## Local session append rollback (fork #303)

- **Files:**
  - `packages/coding-agent/.changes/attach-writers.md`
  - `packages/coding-agent/docs/extensions.md`
  - `packages/coding-agent/src/core/agent-session-runtime.ts`
  - `packages/coding-agent/src/core/agent-session.ts`
  - `packages/coding-agent/src/core/cache-warmer.ts`
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/src/index.ts` (the writer guard export)
  - `packages/coding-agent/src/modes/interactive/components/session-selector.ts`
  - `packages/coding-agent/src/modes/interactive/components/tree-selector.ts`
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
  - `packages/coding-agent/test/cache-warmer.test.ts`
  - `packages/coding-agent/test/interactive-mode-import-command.test.ts`
  - `packages/coding-agent/test/interactive-mode-resume-missing-cwd.test.ts`
  - `packages/coding-agent/test/session-manager/save-entry.test.ts`
  - `packages/coding-agent/test/suite/agent-session-bash-persistence.test.ts`
  - `packages/coding-agent/test/suite/agent-session-retry-events.test.ts`
  - `packages/coding-agent/test/suite/agent-session-write-recovery.test.ts`
  - `packages/coding-agent/test/suite/virtual-models.test.ts`
- **Reason:** A local save that failed partway left a partial line, and reopening
  then dropped the next saved entry. A failed append now truncates the file to its
  previous length, and a failed first write removes the file it just created. The
  save still reports its error, and reports both errors if the undo also fails.
  An append after an unterminated last line starts on a new line. A full rewrite,
  including the migration of an old session file, writes a temporary file beside
  the session and renames it over the target, so a failed write leaves the old
  file unchanged.

  The ordinary Prime CLI uses the daemon's guard on the
  canonical transcript path for opens that can repair or migrate, appends and
  rollback, rewrites, forks that write, and picker deletion. It reports
  `session_already_active` if a live worker holds the lease. It does not claim
  or reclaim a worker lease. If the initial guard creation fails with `EACCES`
  or `EROFS`, an unheld writable transcript can still be appended to. The
  interactive editor and pickers report a refused write instead of exiting or
  showing an unsaved name or label. A replacement refused before teardown keeps
  the current session and draft. A failed replacement after teardown is fatal.
  In plain Pi, this includes choosing to continue or fork when `/import` or
  `/resume` finds a missing folder. Hosted launches and window moves offer only
  Fork and Cancel; an explicit plain launch with a session file path keeps
  all three choices.
  Refused transcript writes during a run or its cleanup release idle waiters.
  A start that fails before dispatch does not report a started or settled run.
  A failure in the session's own agent-event handling, including a throwing
  session listener, stops retry, automatic compaction, and continuation. A
  failed turn-end boundary also stops them. A routing error before the first
  provider call still follows the normal retry policy. A `message_end` failure
  after a message other than an assistant message has its entry and a deliberate
  stop that discards an injected input do not mark the run. A marked run restores live context from saved entries
  before settlement, even if a saved error reply lets the prompt resolve.
  `agent_before_settle` is skipped and `turn_end` handlers may not run. When
  the session API rejects, it preserves the first error. Unsaved local next-turn
  notes, pending custom messages, and Bash results stay queued until they can
  save. Local messages still queued for delivery wait for the next prompt. With
  no later prompt, `pi -p` exits without delivering them. Saved entries and
  refused user prompts are not queued again. Cache warming stops if it cannot
  save usage and reports why in `/session`.
- **Limits:** No `fsync`, so this covers failed writes, not power loss.
  Rollback can remove an append from a writer that bypasses the guard. A slow
  synchronous write or `trash` can outlast the five-second guard stale limit.
  An already-open
  plain session can append from an old branch tip if a worker opens and closes
  the transcript between writes. The cached full-file `flushStorage()` has no
  freshness check and no production caller. Explicit export paths and other
  arbitrary file writes are outside the guard. A refused thinking-level change
  may still take effect in memory. A message kept after a refused save can be
  saved after a newer one sent while idle.

  A full rewrite needs a writable folder. It does not keep the owner, hard
  links, or extended attributes.
  It also converts an old-format file that is itself read-only.
- **Kind:** upstreamable hook
- **Removal condition:** Remove when pi's `SessionManager` leaves no partial line
  or partial new file after a failed local save, and keeps the old file when a
  full rewrite fails. Remove the guard and UI handling when pi coordinates
  these native writes with the daemon, keeps unheld writable transcripts usable,
  and reports refusals without crashing or silently dropping cache usage.
  Drop the run cleanup change when pi settles the run even if pending result
  persistence fails, without suppressing retries for ordinary routing errors.

## Hosted session model and effort restore

- **Files:** `packages/coding-agent/src/core/sdk.ts`
- **Reason:** A hosted session can be reopened before it has any messages. Pi
  restores the saved model and thinking level only when the session has
  messages. `restoreEmptySession` lets the daemon worker restore them through
  pi's own selection and sign-in check. If the saved model is unavailable, pi
  picks its fallback and the saved choice stays in the transcript. Without the
  option, model selection and saved metadata do not change.
- **Limit:** After the fallback model has answered a prompt, pi restores that
  model on the next reopen unless the user has since chosen another one.
- **Kind:** required integration.
- **Removal condition:** Remove when pi restores the saved model and thinking
  level of a session with no messages, uses its fallback when the model is
  unavailable, and does not overwrite the saved choice.

## Shared auth and settings writes

- **Files:**
  - `packages/coding-agent/.changes/s2c-shared-store-writes.md`
  - `packages/coding-agent/src/core/auth-storage.ts`
  - `packages/coding-agent/src/core/settings-manager.ts`
  - `packages/coding-agent/src/utils/atomic-file.ts`
  - `packages/coding-agent/test/auth-storage.test.ts`
  - `packages/coding-agent/test/settings-manager.test.ts`
- **Reason:** The two Prime builds can write the same auth and settings files.
  Match the 30-second auth stale-lock threshold in both lock paths. Create
  missing auth with an exclusive open at the resolved target, including a
  missing symlink target in an existing directory. Use mode `0600` and ignore
  only `EEXIST` so a concurrent first login is not erased. If another writer
  creates global or project settings before the first save takes the lock,
  reread and merge under that lock.

  Write provider auth and global or project settings to an exclusive
  temporary file beside the resolved target. Rename it over the target so
  unlocked readers see complete files. Keep the symlink and existing mode bits.
  The async auth writer checks for a lost lock before rename. A failed
  replacement keeps the old file and reports the original error.
- **Limits:** The target directory must allow creating and renaming a sibling
  file even if the target itself is writable. There is no in-place fallback or
  `fsync`. Replacement does not preserve inode identity, hard links, ownership,
  or extended ACLs. Changelog storage is unchanged. The models store and local
  MCP OAuth files keep in-place writes.
  A read-only auth or settings file can still be replaced if its directory permits it.
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when pi matches the shared auth lock and
  first-write behavior, merges the first settings write under lock, and
  publishes complete files without losing symlinks, mode bits, or the old
  file on failure. Verify both writer orders before removing the carry.

## Fork PR and review instructions

- **Files:** `.github/PULL_REQUEST_TEMPLATE.md`, `REVIEW.md`.
- **Reason:** Ask authors for scope and check evidence; give reviewers the fork’s
  finding, severity and privacy rules.
- **Kind:** intentional difference
- **Removal condition:** Remove when repository-wide templates and review rules
  cover the same requirements for fork PRs.

## Guard GitHub pushes

- **Files:** `.husky/pre-push`, `scripts/pre-push-guard.sh`,
  `scripts/check-push-guard.mjs`.
- **Reason:** Reject remote branch deletions and mirror-like pushes to GitHub.
  Exercise allowed and refused operations using local fixtures.
- **Kind:** intentional difference
- **Removal condition:** Remove only when the supported push path enforces
  equivalent protection for every GitHub remote this hook protects.

## Fork CI and reproducible check inputs

- **Files:** `.github/workflows/fork-ci.yml`, `.node-version`,
  `scripts/hydrate-pinned-model-data.mjs`,
  `scripts/hydrate-pinned-model-data.test.mjs`.
- **Reason:** Run the fork’s checks on `next` with a shared Node pin. Hydrate
  the content-verified catalog revision before checks instead of using a live
  model listing.
- **Kind:** required integration
- **Removal condition:** Retire the CI workflow when its replacement runs the
  same fork checks on PRs and landed `next`. Retire each pin or hydrator only
  when that check path gets the same reproducible input without it.

## Review labels on PRs into `next`

- **Files:** `.github/workflows/review-labels.yml`
- **Reason:** Set `needs-axr`, `needs-agy` and `ready-to-merge` on PRs into
  `next`, as on fork `main`. The file is an unchanged copy of fork `main`'s.
  Its `review-gate` job runs only for PRs into `main`.
- **Kind:** intentional difference.
- **Removal condition:** Remove when the fork stops using review labels, or when
  `next` replaces `main` and another workflow sets them.

## Fork test policy and seeded PR checks

- **Files:** `scripts/check-test-policy.mjs`, `scripts/check-test-policy.test.mjs`,
  `scripts/fork-pr-check.mjs`.
- **Reason:** Check fork test rules, report the test-to-source line balance and
  run changed test files with fixed shuffle seeds.
- **Kind:** intentional difference
- **Removal condition:** Remove each check only when the fork’s standard
  validation enforces the same test rule or the fork retires that rule.

## Prime workspace and isolated tests

- **Files:** `packages/prime/.gitignore`, `packages/prime/package.json`,
  `packages/prime/scripts/build-bundle.mjs`, `packages/prime/tsconfig.build.json`,
  `packages/prime/vitest.config.ts`, `packages/prime/test/daemon/fixtures.ts`,
  `packages/coding-agent/test/setup-product-home.ts`.
- **Reason:** Build and test the separate CLI, supervisor and worker. Give
  fixtures private service paths and prevent coding-agent tests from using the
  real product home.
- **Kind:** required integration
- **Removal condition:** Retire the workspace wiring when the standard build
  supplies the same entries and assets. Keep test isolation until the shared
  fixtures enforce the same boundaries.

## Hosted daemon and attached window

- **Files:** `packages/prime/{README.md,docs/privacy.md,src/cli.ts}`,
  `packages/prime/src/daemon/{attach,input,lease,protocol,storage,supervisor,terminal-relay,worker}.ts`,
  `packages/prime/test/cli.test.ts`,
  `packages/prime/test/daemon/{attach,cotal,exit-trace,hosted-extensions,lease,lifecycle,mcp-host,messages,protocol,restart,supervisor}.test.ts`,
  `packages/prime/test/daemon/wire.ts`.
- **Hosted Pi seams:** `packages/coding-agent/src/core/agent-session.ts` separates updating host bindings
  from emitting startup events. `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
  keeps the native interface in its worker across detach and reattach. It seeds the current assistant
  response before subscribing and shows startup diagnostics once per presentation. Only hosted views
  can create an assistant row from an update or end without a start. A move applies the draft before
  activating the target window. A failed move restores the prior text only if the target composer has
  not changed since preparation. A successful move clears the source only if it still holds the parked text.
  The discard check treats that transferred text as empty. `packages/coding-agent/src/core/input-controller.ts`
  lets the daemon count extension commands, shortcuts and direct input handlers as use before they run. Hosted
  inline custom dialogs keep the composer's current text, including changes an extension made in its dialog.
  The coding-agent entry point exposes the terminal interface, `matchesKey`, `isKeyRelease`, and the
  existing settings diagnostic collector to Prime. While a reservation is pending, the foreground
  window handles Ctrl+C itself even if its native terminal reader has started. Startup questions
  ignore key releases unless the focused component opts in, as in the normal interface.
  `packages/tui/src/{terminal,tui}.ts` lets an injected terminal defer drawing until its previous paint
  drains and end only the window on a presentation error. `ProcessTerminal.stop()` can leave raw
  input with the foreground discarding reader during a move. `packages/coding-agent/src/core/settings-manager.ts`
  exposes the configured external editor command and a shared fallback, so the window applies its own
  environment. The interactive `theme/theme.ts` uses the attached terminal's color mode for file-backed
  themes. `theme/theme-controller.ts` refreshes colors without replacing an in-memory theme on attach.
  Failed color updates end only the hosted window that requested the query. A hosted detach clears the
  old terminal’s pending color queries. Plain terminals still accept late replies.
  `program-status-reporter.ts` seeds a running session's status and resends it on each window activation. The interactive `components/session-selector.ts`
  delegates hosted picker writes to the owner. `components/extension-editor.ts`, `external-editor.ts`,
  and `bug-report.ts` use the foreground window for hosted external edits. An external edit does not
  settle an extension's editor dialog on detach. The editor updates its warning and redraws after
  the foreground result.
  Remove these seams when upstream offers equivalents and the plain and hosted lifecycle tests pass.
- **Upstream tests:** Explicit plain-mode fixture settings and the dialog helpers keep the original
  assertions for plain Pi. Remove these fixture additions with the hosted interfaces that need them.
  - `packages/coding-agent/test/interactive-mode-clone-command.test.ts`
  - `packages/coding-agent/test/interactive-mode-compaction.test.ts`
  - `packages/coding-agent/test/interactive-mode-extension-dialogs.test.ts`
  - `packages/coding-agent/test/interactive-mode-import-command.test.ts`
  - `packages/coding-agent/test/interactive-mode-paste.test.ts`
  - `packages/coding-agent/test/interactive-mode-resume-missing-cwd.test.ts`
  - `packages/coding-agent/test/interactive-mode-startup-input.test.ts`
  - `packages/coding-agent/test/interactive-mode-status.test.ts`
  - `packages/coding-agent/test/interactive-mode-suspend.test.ts`
  - `packages/coding-agent/test/suite/regressions/5080-signal-shutdown-extension-cleanup.test.ts`
  - `packages/coding-agent/test/suite/regressions/5724-sigterm-signal-exit.test.ts`
  - `packages/coding-agent/test/suite/regressions/5943-session-start-notify.test.ts`
  - `packages/coding-agent/test/suite/regressions/7829-invalid-settings-warning.test.ts`
  - `packages/coding-agent/test/suite/regressions/9068-user-bash-fail-closed.test.ts`
  - `packages/coding-agent/test/suite/regressions/startup-session-rebind-duplicate-subscription.test.ts`
  Hosted binding, theme parity and terminal-relay coverage also extends:
  - `packages/coding-agent/test/extension-editor.test.ts`
  - `packages/coding-agent/test/interactive-tui.test.ts`
  - `packages/coding-agent/test/resource-loader-theme.test.ts`
  - `packages/coding-agent/test/theme-controller.test.ts`
  - `packages/tui/test/terminal.test.ts`
  - `packages/tui/test/terminal-colors.test.ts`
- **Hosted input parity:** The resident interface attaches clipboard images only when their generated
  paths remain in the submitted draft. Remove this hosted-only attachment path when upstream delivers
  clipboard image content on submit with the same refusal and queued-input behavior. The coding-agent
  entry point also exposes the editor and resume reporter so only the window owns the real terminal.
- **Held input with a bad row (#222):** Close saves each held input on its own. One that cannot be
  encoded, or could not be read back, is reported undelivered by count, without its text, and the close
  still fails. Remove this when a replacement saves the other inputs in the same way.
- **Reason:** Own long-lived sessions behind a local socket, fence transcript
  writers, restore stopped and restarted workers, and bind the remote terminal
  and its dialogs to one worker. A move commits only after the target is ready
  and both bindings pass their identity checks. A source park timeout closes the window without
  reattaching that binding or stopping a target worker that opened successfully. The native interface replaces
  the old projected history and dialog protocol. Validate model and credentials at admission
  and keep stop, failed-create and cleanup effects scoped to their owner.
  Eligible interactive launches start or join the selected daemon and use the same window
  relay as explicit attach. Retire this routing when upstream offers the same selectors,
  project trust, plain opt-outs and startup custody. `cli.ts` also sets up the kernel and handles `notify`.
  `pi-agent restart` replaces one daemon after consent and reports each root, so it alone holds the ready
  reply until startup recovery ends. It takes the word `restart` from the prompt arguments. Retire it when
  upstream restarts a hosted daemon with the same consent, refusals and per-root report.
- **Kind:** required integration
- **Removal condition:** Retire each path only when the replacement preserves
  its socket and transcript custody, stop and recovery behavior, remote input
  and dialog semantics, fail-closed project trust, and ownership checks before
  session deletion.

## Native child and Cotal session delivery

- **Files:** `packages/prime/src/daemon/{cotal,cotal-names,messages,rlm-host}.ts`,
  `packages/prime/runtime/src/{agent_message,agent_observe}/__init__.py`,
  `packages/prime/test/daemon/{cotal,messages,rlm-host}.test.ts`.
- **Reason:** Start and observe hosted children, exchange addressed native or
  Cotal messages, and keep family cleanup, enrollment and wake ownership with
  the correct session. Confirm storage separately from recipient delivery.
- **Kind:** required integration
- **Removal condition:** Retire when the host provides equivalent child custody,
  addressed delivery, verified receipts and owner-scoped cleanup. Require a
  loopback broker and private key files. Report startup fallback to native
  delivery, but never fall back after a failed Cotal send. Acknowledge accepted
  deliveries only after saving them. Log and acknowledge invalid deliveries.

## Child replies are not reported as silence (#874)

- **Files:** `packages/prime/src/daemon/{input,messages,rlm-host,storage,worker}.ts`,
  `packages/prime/test/daemon/{cotal,messages,rlm-host}.test.ts`.
- **Reason:** A child that sent its parent a confirmed message in its first run
  gets no no-reply notice when that run completes, and the saved child record
  reports the reply. A failed save of the mark is only logged, so the parent can
  get one extra notice but the send never fails or repeats.
- **Kind:** required integration
- **Removal condition:** Retire when the replacement child host saves confirmed
  parent replies and suppresses only the no-reply notice.

## Agent-owned heartbeats

- **Files:** `packages/prime/src/daemon/heartbeats.ts`,
  `packages/prime/runtime/src/rlm_heartbeat/__init__.py`,
  `packages/prime/test/daemon/heartbeats.test.ts`,
  `packages/prime/test/daemon/fixtures/heartbeat-claim.ts`.
- **Reason:** Persist a session’s recurring jobs and wake only their owner.
  Test due, cancelled and interrupted delivery without waiting for a real interval.
- **Kind:** required integration
- **Removal condition:** Retire when the host persists and delivers equivalent
  session-owned jobs with the same cancellation and recovery behavior.

## Persistent Python kernel and tools

- **Files:** `packages/prime/runtime/{pyproject.toml,uv.lock}`,
  `packages/prime/runtime/src/rlm/*`,
  `packages/prime/src/{ipython,kernel-setup,orphan-process-journal}.ts`,
  `packages/prime/src/kernel/*.ts`, `packages/prime/src/utils/{child-process,semaphore}.ts`,
  `packages/prime/src/daemon/mcp-host.ts`, `packages/prime/test/daemon/mcp-host.test.ts`,
  `packages/prime/test/{ipython,kernel-setup,orphan-process-journal,repl-manager}.test.ts`.
- **Reason:** Run Python with a locked runtime in a private environment. Restore
  saved state, contain child processes, and route named MCP and typed tools
  through the host while preserving configuration origin and trust.
  `rlm/harness.py` saves local and global harness state as user data.
  `ipython.ts` registers the network hooks and wires hosted compaction.
- **Kind:** required integration
- **Removal condition:** Retire each integration when the host supplies the
  same runtime selection, process custody and tool permissions, and preserves
  saved kernel state and local and global harness data.

## Keep unrevived Python state after a rejected restore (#639)

- **Files:** `packages/prime/src/kernel/repl-manager.ts`,
  `packages/prime/src/ipython.ts`, `packages/prime/test/repl-manager.test.ts`,
  `packages/prime/test/ipython.test.ts`.
- **Reason:** Carry the failed-restore overwrite protection from
  [fork `main` #632](https://github.com/peterkc/prime-agent/pull/632) into Next's
  existing startup retry and in-place repair. Closing before a user frame is
  written leaves the originals where they were. The first post-cell save keeps
  the previous state before it can dispatch. Unlike Main, Next publishes one
  staged directory and never moves the originals. The first result names the
  original paths and planned directory, including when only the payload exists.
- **Kind:** required integration.
- **Removal condition:** Remove together with the partial-restore entry below;
  they share one save check and recovery copy. Require the native host to leave
  the originals untouched when closing without a user cell, preserve the old
  pair before saving new work after failed restore, refuse writes when recovery
  fails, and report the recovery location without changing retry.

## Keep unrevived Python state after a partial restore (#644)

- **Files:** `packages/prime/src/kernel/repl-manager.ts`,
  `packages/prime/src/ipython.ts`, `packages/prime/test/repl-manager.test.ts`,
  `packages/prime/test/ipython.test.ts`.
- **Reason:** Carry the successful user-frame requirement from
  [fork `main` #644](https://github.com/peterkc/prime-agent/pull/644) for partial
  restores. Next uses the same write check and recovery directory as for a
  rejected restore. Recovery copies are not deleted automatically. The active
  payload and manifest still publish separately.
- **Kind:** required integration.
- **Removal condition:** Remove together with the rejected-restore entry above.
  Require the native host to leave the originals untouched when closing without
  a user cell after a partial restore, save new work after keeping the pair,
  protect queued saves and pruning in startup and repair, and report the failed
  values and the exact kept-copy path.

## Network defaults and privacy capture

- **Files:** `packages/prime/src/network.ts`, `packages/prime/src/ipython.ts`,
  `packages/prime/docs/privacy.md`, `packages/prime/test/network.test.ts`,
  `packages/prime/test/privacy-capture/*`.
- **Reason:** Keep management traffic off by default without disabling chosen
  providers or MCP servers. Warn when fd or ripgrep is missing, because the
  offline default blocks pi's download of them. Remove pi's identity headers
  (`HTTP-Referer`, `X-OpenRouter-Title`, `X-OpenRouter-Categories`,
  `X-BILLING-INVOKE-ORIGIN` and `x-opencode-client`) from agent requests unless
  the user's configuration sets them. Check the boundary with synthetic
  providers and isolated network and process observations.
- **Kind:** intentional difference
- **Removal condition:** Retire the offline override and its missing-tool warning
  when the supported startup path has the same default and opt-in. Remove the
  header hook only when pi sends none of these headers by default, or has a
  setting that Prime uses to turn them off. Keep capture coverage until another
  isolated check distinguishes management traffic from approved connections.

## Stage 2d: private user folder and no project folder at HOME

- **Files:**
  - `packages/coding-agent/.changes/private-user-folder.md`
  - `packages/coding-agent/docs/configuration.md`
  - `packages/coding-agent/docs/security.md`
  - `packages/coding-agent/docs/sessions.md`
  - `packages/coding-agent/src/cli/args.ts`
  - `packages/coding-agent/src/config.ts`
  - `packages/coding-agent/src/core/extensions/loader.ts`
  - `packages/coding-agent/src/core/package-manager.ts`
  - `packages/coding-agent/src/core/project-trust.ts`
  - `packages/coding-agent/src/core/prompt-templates.ts`
  - `packages/coding-agent/src/core/resource-loader.ts`
  - `packages/coding-agent/src/core/settings-manager.ts`
  - `packages/coding-agent/src/core/skills.ts`
  - `packages/coding-agent/src/core/trust-manager.ts`
  - `packages/coding-agent/src/extensions/mcp/cli.ts`
  - `packages/coding-agent/src/extensions/mcp/config.ts`
  - `packages/coding-agent/src/extensions/mcp/index.ts`
  - `packages/coding-agent/src/locations.ts`
  - `packages/coding-agent/src/main.ts`
  - `packages/coding-agent/src/modes/interactive/components/config-selector.ts`
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
  - `packages/coding-agent/src/package-manager-cli.ts`
  - `packages/coding-agent/test/config-selector.test.ts`
  - `packages/coding-agent/test/config.test.ts`
  - `packages/coding-agent/test/deleted-cwd.test.ts`
  - `packages/coding-agent/test/mcp-command.test.ts`
  - `packages/coding-agent/test/package-manager.test.ts`
  - `packages/coding-agent/test/trust-manager.test.ts`
  - `packages/prime/docs/privacy.md`
  - `packages/prime/test/cli.test.ts`
  - `packages/prime/test/ipython.test.ts`
  - `packages/prime/runtime/src/rlm/mcp_base.py`
  - `packages/prime/runtime/src/rlm/harness.py`
  - `packages/prime/runtime/src/rlm/agent_dir.py`
- **Reason:** The default user folder is `<product home>/agent`, apart from the
  `.prime/agent` folder another build uses (`HOME/.prime/agent`). When the default
  project folder is that folder, at HOME or through a link, there is no project
  layer: reads skip it and local project writes refuse. The explicit-selector
  startup check uses the same comparison. `PI_AGENT_PROJECT_DIR` and other projects
  are unchanged. The kernel's fallback user folder is `agent` under the product
  home. **Limit:** a client that names the daemon's default project path explicitly
  at HOME is accepted as matching, and the daemon's own selector decides.
- **Kind:** intentional difference.
- **Removal condition:** Remove when pi selects its default user folder below the
  product home and itself never takes another build's user folder
  (`HOME/.prime/agent`) as a default project folder.

## Stage 2d: depth zero in plain session headers

- **Files:**
  - `packages/coding-agent/src/core/agent-session-runtime.ts`
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/test/session-id-readonly.test.ts`
  - `packages/coding-agent/test/session-manager/file-operations.test.ts`
  - `packages/coding-agent/test/suite/agent-session-runtime.test.ts`
  - `packages/prime/test/daemon/attach.test.ts`
  - `packages/prime/test/daemon/cotal.test.ts`
  - `packages/prime/test/daemon/rlm-host.test.ts`
  - `packages/prime/README.md`
- **Reason:** New saved plain sessions record `rlmDepth: 0`, the header field
  extensions use to tell a root from a child. Forks keep the source value or its
  absence, and opening, importing or resuming never adds one. The mark is not
  proof of daemon ownership.
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when pi's session header records delegation depth
  for new sessions, forks keep the source's depth or its absence, and opening or
  importing adds none.

## Stage 2e: MCP event watches

- **Files:**
  - `packages/coding-agent/.changes/mcp-events.md`
  - `packages/coding-agent/src/core/mcp-servers.ts`
  - `packages/coding-agent/src/extensions/mcp/events.ts`
  - `packages/coding-agent/src/extensions/mcp/index.ts`
  - `packages/coding-agent/src/extensions/mcp/runtime.ts`
  - `packages/coding-agent/test/mcp-extension.test.ts`
  - `packages/coding-agent/test/suite/agent-session-mcp.test.ts`
  - `packages/prime/test/daemon/attach.test.ts`
  - `packages/prime/test/daemon/events-fixture.ts`
- **Reason:** The native MCP client can watch stdio servers that support the poll
  part of MCP Events (SEP-3415) on protocol 2026-07-28. A watch reports once,
  then ends: events already there at the first poll are the result of the start
  call, and later ones arrive through Pi's follow-up input. Watches live in
  memory. Stdio clients
  declare the `io.modelcontextprotocol/events` capability, also in `initialize`
  for servers of earlier revisions. `packages/mcp` is unchanged.
- **Kind:** intentional difference.
- **Removal condition:** Remove when pi's built-in MCP integration watches MCP
  Events on stdio servers and hands each occurrence to the session as input.

## Stage 2e: native interactive launch routing (D5, D7)

- **Files:**
  - `packages/coding-agent/src/core/session-cwd.ts`
  - `packages/coding-agent/src/cli/args.ts`
  - `packages/coding-agent/src/cli/file-processor.ts`
  - `packages/coding-agent/src/cli/initial-message.ts`
  - `packages/coding-agent/src/core/agent-session.ts`
  - `packages/coding-agent/src/core/input-controller.ts`
  - `packages/coding-agent/src/core/model-resolver.ts`
  - `packages/coding-agent/src/core/model-runtime.ts`
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/src/core/settings-manager.ts`
  - `packages/coding-agent/src/index.ts`
  - `packages/coding-agent/src/main.ts`
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
  - `packages/coding-agent/test/args.test.ts`
  - `packages/coding-agent/test/interactive-mode-paste.test.ts`
  - `packages/coding-agent/test/model-runtime-credential-sync.test.ts`
  - `packages/prime/test/cli.test.ts`
  - `packages/prime/test/daemon/{attach,hosted-extensions,lifecycle,supervisor}.test.ts`
- **Reason:** The Prime entry can use Pi’s parsed interactive launch, selected
  session, project trust and trusted session location before Pi opens a
  transcript. Selecting writes nothing. Pi identifies plain-only
  options without exposing their values, and still owns the plain dispatch,
  extension flags and diagnostics. The hosted window reuses the native file
  reader, prompt composition and admission after commit. A user stop ends the
  launch sequence; the existing input controller still owns admitted prompts.
  The hosted missing-folder offer reuses the native selector without Continue.
  A window sends a separate move only after Fork; the supervisor checks the
  original folder again, using the launch fork path without writing the source.
  Plain and hosted openings share the `enabledModels` scope and first-model rule.
  Availability reads return their own model list even when a newer pass owns
  the shared snapshot.
  Daemon start reads only global settings for `httpProxy`, without a project.
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when Pi exposes the same pre-transcript launch
  decision, post-commit input handling, and fork-only hosted recovery. Remove
  each shared hook when Pi provides the same scope and first-choice rule
  (`resolveStartupModelScope`), per-call availability results under overlap
  (`ModelRuntime.getAvailable()`), or global-only settings reads
  (`SettingsManager.readGlobalSettings`).

## Startup keeps a signed-in extension provider's model

- **Files:**
  - `packages/coding-agent/src/core/model-resolver.ts`
  - `packages/coding-agent/src/core/sdk.ts`
  - `packages/coding-agent/test/model-resolver.test.ts`
  - `packages/coding-agent/test/sdk-session-manager.test.ts`
- **Reason:** Registering an extension provider starts a background refresh. It
  can supersede the refresh that startup awaits and leave the availability
  snapshot without that provider. Startup then opened another model instead of
  the saved default, without a message, or instead of the saved session's model,
  with a "Could not restore model" warning. When the snapshot lacks the provider,
  startup now asks it directly, as prompt admission already does, and never waits
  for the background refresh.
- **Kind:** upstreamable hook.
- **Removal condition:** Remove when pi keeps the named model of a signed-in
  extension provider while a newer refresh is pending.

## Standalone pi-agent release

- **Files:**
  - `scripts/build-binaries.sh`
  - `scripts/local-release.mjs`
  - `scripts/smoke-test-codemode-binary.mjs`
  - `.github/workflows/build-binaries.yml`
  - `README.md`
  - `packages/coding-agent/package.json`
  - `packages/coding-agent/src/config.ts`
  - `packages/coding-agent/.changes/standalone-pi-agent.md`
  - `packages/prime/README.md`
  - `packages/prime/src/bun-cli.ts`
  - `packages/prime/tsconfig.build.json`
  - `packages/prime/src/cli.ts`
  - `packages/prime/src/daemon/supervisor.ts`
  - `packages/prime/src/daemon/worker.ts`
  - `packages/prime/src/kernel-setup.ts`
  - `packages/prime/src/utils/child-process.ts`
  - `packages/prime/tsconfig.bun-aot.json`
  - `tsconfig.json`
  - `packages/prime/.changes/standalone-pi-agent.md`
  - `packages/prime/.changes/standalone-aot.md`
- **Reason:** Compile the Prime CLI, supervisor and worker into one `pi-agent`
  executable and ship its Python runtime beside the existing binary assets.
  Use the same build script for the local npm command and release archives.
  Optional host-only AOT uses the same entry with the built workspace packages.
  The release smoke test checks that a daemon role cannot start without IPC.
  The Node CLI and npm `pi` command still use their own entries.
  `config.ts` is listed because the program's update text points to this fork.
- **Kind:** required integration (the `packages/prime` files are fork-only).
- **Removal condition:** Remove when the fork no longer ships standalone
  pi-agent or a shared build ships the same daemon, workers and Python setup.

## Unique entry IDs when converting version 1 sessions (peterkc/prime-agent#811)

- **Files:**
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/test/session-manager/migration.test.ts`
- **Reason:** Without a storage backend, the version 1 conversion checked each new
  short ID against an empty set, so two entries could get the same ID. It now
  records every assigned ID, as fork `main` does.
- **Kind:** upstream backport
- **Removal condition:** Remove when pi adds each converted ID to the set itself,
  also without a storage backend.

## Exports keep existing files (peterkc/prime-agent#840, #900)

- **Files:**
  - `packages/coding-agent/src/core/session-export.ts`
  - `packages/coding-agent/src/core/export-html/index.ts`
  - `packages/coding-agent/src/modes/interactive/interactive-mode.ts`
  - `packages/coding-agent/docs/usage.md`
  - `packages/coding-agent/docs/cli.md`
  - `packages/coding-agent/test/export-jsonl-share.test.ts`
  - `packages/coding-agent/test/export-html-embedded-scripts.test.ts`
- **Reason:** An export path can name a saved session or another file. A JSONL
  export creates only a new file, and `/export` picks it for `.jsonl` in any
  letter case. An HTML export replaces only an empty file or a page that starts
  with the exported page's fixed header, and checks and writes through one handle. It appends to a
  new or empty file, so bytes that another process writes there stay. Fork `main`
  does not append, and accepts the page title anywhere in the first 512 bytes.
- **Kind:** upstreamable fix.
- **Removal condition:** Remove when pi keeps existing files in both exports.

## Resume an exact name (peterkc/prime-agent#894)

- **Files:**
  - `packages/coding-agent/src/cli/args.ts`
  - `packages/coding-agent/src/main.ts`
  - `packages/coding-agent/src/core/session-manager.ts`
  - `packages/coding-agent/docs/cli.md`
  - `packages/coding-agent/docs/sessions.md`
  - `packages/coding-agent/test/args.test.ts`
  - `packages/coding-agent/test/session-manager/file-operations.test.ts`
- **Reason:** pi's `--resume` takes no value, so the word after it was sent to
  the picked session as a prompt. It now names one saved session, as on fork
  `main`, but matches the exact name only and never offers a fork.
  `SessionManager.open` takes an optional expected session ID for the local
  open: a missing, empty or different file is refused at the read, before it is
  created, repaired or migrated. A hosted open checks the ID in the worker.
- **Kind:** intentional difference.
- **Removal condition:** Remove when pi takes a name on `--resume`, never sends
  it as a prompt, and refuses when the name is not exactly one unchanged session
  with an existing project folder, or when another session selector is given.

## Hosted workers start with the window's environment (peterkc/prime-agent#857)

- **Files:**
  - `packages/prime/src/daemon/attach.ts`
  - `packages/prime/src/daemon/protocol.ts`
  - `packages/prime/src/daemon/supervisor.ts`
  - `packages/prime/README.md`
  - `packages/prime/docs/privacy.md`
- **Reason:** A daemon keeps the variables of the shell that started it, so a
  session opened in another project could see that project's keys. A launching
  window sends its environment, and a worker it starts gets that environment with
  the daemon's location variables. The daemon keeps it in memory for the root.
  Fork `main` instead overlays the window's values on the daemon's, refreshes
  repository defaults and keeps the daemon's values for names the window lacks.
- **Kind:** intentional difference (differs from fork `main`; Prime-only files).
- **Removal condition:** Remove when pi's hosted runtime gives each worker the
  environment of the client that starts it.
