# Settings

Prime Agent uses JSON settings files with project settings overriding global settings.

| Location | Scope |
|----------|-------|
| `~/.prime/agent/settings.json` | Global (all projects) |
| `.prime/agent/settings.json` | Project (current directory) |

Edit directly or use `/settings` for common options.

## All Settings

### Model & Thinking

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `defaultProvider` | string | - | Default provider (e.g., `"anthropic"`, `"openai"`) |
| `defaultModel` | string | - | Default model ID |
| `saveModelChangesAsDefault` | boolean | `false` | Global-only opt-in to save model and thinking changes as defaults for new sessions |
| `subagentDefaultModel` | string | - | Model selector (`"provider/id"`) used when `rlm.spawn` does not pin a model; unset inherits the parent model |
| `imageModel` | string | none | Model (`"provider/model-id"` or a bare id) that serves turns attaching images when the session model does not accept image input |
| `decisionApi.systemOneModel` | string | none | Decision model reference (`"provider/model-id"` or a bare id) using `api: "systemone"` |
| `defaultThinkingLevel` | string | `"medium"` | `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` |
| `thinkingBudgets` | object | - | Custom token budgets per thinking level |

`subagentDefaultModel` applies only to spawned subagents whose `rlm.spawn` call omits `model=`. An explicit `model=` per spawn always wins, and an unset setting keeps the inherit-parent behavior. If the configured default is unavailable, unauthenticated, or expired, the spawn fails with that error instead of silently falling back.

Model and thinking changes apply only to the current session by default and survive resume. Enable **Save model changes as default** in `/settings` to save later changes globally. In `/model`, press `ctrl+alt+s` (`app.model.saveDefault`) to select a model and save its resulting effort as the default once. Enter follows `saveModelChangesAsDefault`. Extensions still save defaults unless they pass `persist: false`.

In a running daemon session, use `/reload` after changing this toggle to apply it before the next model or effort change.

When `defaultThinkingLevel` is unset, new sessions start at `"medium"` reasoning, clamped to the levels each model supports.

`imageModel` routes image turns on text-only session or subagent models. When a
turn attaches images and the selected model has no image input, that turn (and
its retries and post-compaction continuations) is served by the configured
image-capable model instead; the session model selection stays unchanged, and
the routed assistant messages record the model that served them. Later
image-free turns return to the session model, where images already in the
transcript appear as "(image omitted: model does not support images)"
placeholders. With no `imageModel` set (default), image turns on a text-only
model fail with an actionable error instead of silently dropping the images:
switch the session model with `/model` or configure `imageModel`. Set
`images.blockImages: true` to drop images everywhere instead of routing or
refusing.

`decisionApi.systemOneModel` selects the model for `decision_api.decide()` and
`decision_api.Loop`. The bundled `decision-api` skill is hidden while this setting
is unset. The model must use `api: "systemone"`. Jev accepts text only: omit images.

For TypeSafe, add this provider to `~/.prime/agent/models.json`:

```json
{
  "providers": {
    "typesafe": {
      "api": "systemone",
      "baseUrl": "https://api.typesafe.ai/v1",
      "apiKey": "!doppler secrets get TYPESAFE_API_KEY --plain",
      "models": [{ "id": "jev-1.13.0", "input": ["text"] }]
    }
  }
}
```

Then set `"decisionApi": { "systemOneModel": "typesafe/jev-1.13.0" }` in
`settings.json` and run `/reload`. The host resolves the Doppler command once per
runtime and reuses the credential until a decision fails or the setting changes.
Edits to `models.json` or auth under the same reference need `/reload` to take
effect immediately.

Each call appends one record to `~/.prime/agent/logs/decision-api.jsonl`, including
the full `state` and decision result. Images are recorded only as counts and
SHA-256 hashes. Keep `state` limited to the control task's observations; do not
send code, file contents, secrets, or personal data. If writing the log fails, a
successful decision includes `log_error`; the decision is not retried.

### Autonomous Runs

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `autonomous.maxContinuations` | number or `"unlimited"` | `3` | Continuation budget for autonomous runs |
| `autonomous.maxTurns` | number or `"unlimited"` | `12` | Turn budget for autonomous runs |
| `autonomous.maxTokens` | number or `"unlimited"` | `80000` | Token budget for autonomous runs |
| `autonomous.timeoutMs` | number or `"unlimited"` | `1800000` | Wall-clock budget in milliseconds |

```json
{
  "autonomous": {
    "maxContinuations": "unlimited",
    "maxTokens": 1000000
  }
}
```

These are the persisted defaults for the same limits as the `--autonomous-*` CLI flags and `/autonomous on` budget flags. Set them once so every autonomous run starts with your budget instead of the built-in defaults; explicit flags on a given run still win. Invalid values are ignored per-field, falling back to the built-in defaults.

#### thinkingBudgets

```json
{
  "thinkingBudgets": {
    "minimal": 1024,
    "low": 4096,
    "medium": 10240,
    "high": 32768
  }
}
```

### UI & Display

Conversation output starts at the `chatDetail` level (default `details`). Ctrl+O cycles overview -> details -> all output and saves the choice, so new, resumed, and attached chats open at the level you last picked. The old `hideThinkingBlock` setting no longer controls visibility.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `theme` | string | detected | Theme name (built-ins: `"prime"`, `"dark"`, `"light"`; or custom). Unset uses `"prime"` on dark terminals and `"light"` on light terminals |
| `quietStartup` | boolean | `false` | Hide startup header |
| `treeFilterMode` | string | `"user-only"` | Default filter for `/tree`: `"default"`, `"no-tools"`, `"user-only"`, `"labeled-only"`, `"all"` |
| `chatDetail` | string | `"details"` | Conversation detail level: `"overview"`, `"details"`, or `"all"`. Ctrl+O updates it |
| `editorPaddingX` | number | `0` | Horizontal padding for input editor (0-3) |
| `autocompleteMaxVisible` | number | `5` | Max visible items in autocomplete dropdown (3-20) |
| `showHardwareCursor` | boolean | `false` | Show terminal cursor |

### Update Checks

Stable builds fetch the release manifest at `https://pub-728493de92a943e2a9b2d17b4719f318.r2.dev/latest.json`. Beta builds fetch `beta.json` and continue following beta updates. Override the base URL with `PRIME_AGENT_DOWNLOAD_BASE_URL`.

Set `PI_SKIP_VERSION_CHECK=1` to disable the Prime Agent version update check. Fork builds skip update checks and refuse `update`. Use `--offline` or `PI_OFFLINE=1` to disable startup network operations, including update checks and package update checks.

The stable `latest.json` and beta `beta.json` manifests use the same JSON shape:

```json
{
  "version": "0.73.1",
  "package": "prime-agent",
  "tarball": "releases/v0.73.1/prime-agent-0.73.1.tgz"
}
```

`version` is required. `package` is optional and may also be named `packageName`; it defaults to the current package name. `tarball` is optional; when present, Prime Agent installs that tarball instead of the package name. Relative tarball paths resolve against `PRIME_AGENT_DOWNLOAD_BASE_URL`.

### Pseudonymous usage analytics

Prime Agent sends pseudonymous, aggregate usage and performance events to Prime Intellect. These events include version and operating-system category, onboarding outcome and duration, execution mode (`interactive`, `print`, `json`, `rpc`, or `acp`), run outcomes, TTFT and latency, prompt and turn counts, token usage, tool success counts, retries, and compactions.

Every event also carries a small platform descriptor, used to decide which prebuilt binaries Prime Agent has to ship:

| Property | Values |
|----------|--------|
| `os_family` | `linux`, `darwin`, `win32`, ... |
| `architecture` | `arm64`, `x64`, ... |
| `install_method` | `bun-binary`, `homebrew`, `npm`, `pnpm`, `yarn`, `bun`, `unknown` |
| `libc` | `glibc`, `musl`, `none` (not Linux), `unknown` |
| `libc_version` | glibc runtime version such as `2.39`, else `unknown` |
| `cpu_baseline` | `avx2`, `no_avx2` (both measured on x86_64), `avx2_assumed` (Intel Macs, inferred), `not_applicable` (not x86_64), `unknown` |
| `os_release` | kernel version such as `6.8.0-45-generic` or `24.6.0` |
| `os_product_version` | macOS product version such as `15.6`; `unknown` elsewhere |

Most of these are coarse platform categories shared by millions of machines. `os_release` is the one exception: it is the raw kernel release string, capped at 64 characters. Stock kernel names such as `6.8.0-45-generic` are shared widely, but custom or self-built kernels can embed organization-, user-, or machine-specific labels in that string, so `os_release` is not guaranteed to be non-identifying. The remaining fields contain no hostname, username, path, serial number, or other hardware identifier.

Prime Agent does not send prompts, responses, thinking, tool arguments or results, command text, filenames, paths, repository information, environment variables, credentials, raw error messages, hostnames, usernames, emails, or hardware identifiers. A random installation ID is stored as `telemetry.json` in the configured agent directory (normally `~/.prime/agent/`).

Telemetry can be disabled globally or for an individual project. Project settings can only further restrict telemetry: they cannot re-enable a global opt-out or suppress the global one-time disclosure.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `telemetry.enabled` | boolean | `true` | Send pseudonymous aggregate usage and performance events |

Disable analytics with any of:

```json
{
  "telemetry": {
    "enabled": false
  }
}
```

```bash
PRIME_AGENT_TELEMETRY=0 prime-agent
DO_NOT_TRACK=1 prime-agent
prime-agent --offline
```

`PRIME_AGENT_TELEMETRY_ENDPOINT` overrides the ingestion endpoint for development and self-hosted deployments.

### Warnings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `warnings.anthropicExtraUsage` | boolean | `true` | Show a warning when Anthropic subscription auth may use paid extra usage |

```json
{
  "warnings": {
    "anthropicExtraUsage": false
  }
}
```

### Compaction

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `compaction.enabled` | boolean | `true` | Enable auto-compaction |
| `compaction.reserveTokens` | number | `16384` | Tokens reserved for LLM response |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens to keep (not summarized) |
| `compaction.thinkingLevel` | string | unset | Summary reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; fitted to the summary model's supported levels |
| `compaction.summaryInstructions` | string | unset | Default instructions for history and update summaries; caller instructions follow under a separate label |

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  }
}
```

### Branch Summary

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved for branch summarization |
| `branchSummary.skipPrompt` | boolean | `false` | Skip "Summarize branch?" prompt on `/tree` navigation (defaults to no summary) |

### Retry

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry on transient errors |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts |
| `retry.baseDelayMs` | number | `2000` | Base delay for agent-level exponential backoff (2s, 4s, 8s) |
| `retry.provider.timeoutMs` | number | SDK default | Provider/SDK request timeout in milliseconds |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Max server-requested retry delay before failing (60s) |

When a provider requests a retry delay longer than `retry.provider.maxRetryDelayMs` (e.g. a usage-limit reset hours away), auto-retry stops immediately with an informative error instead of waiting. Set to `0` to disable the cap.

### Wait-for-usage and provider recovery

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `retry.provider.waitForUsage.enabled` | boolean | `true` | Bounded wait-for-recovery loop for quota exhaustion and provider unavailability |
| `retry.provider.waitForUsage.baseDelayMs` | number | `1000` | First ping delay (doubles per ping) |
| `retry.provider.waitForUsage.maxDelayMs` | number | `300000` | Per-ping ceiling (5m) |
| `retry.provider.waitForUsage.maxAttempts` | number | `30` | Abort bound: maximum recovery pings |
| `retry.provider.waitForUsage.maxWaitMs` | number | `900000` | Abort bound: maximum total wait (15m) |
| `retry.provider.waitForUsage.pauseUntilReset` | boolean | `true` | Park quota-blocked sessions until the provider-reported reset instead of dying mid-task |
| `retry.provider.waitForUsage.maxPauseMs` | number | `86400000` | Abort bound: maximum single park (24h; clamped to 7d) |
| `retry.provider.waitForUsage.maxParks` | number | `8` | Abort bound: maximum parks per quota episode |
| `providerBackupModel` | string | none | Backup model ("provider/model-id" or bare id) used while the primary is quota-blocked or unavailable |

The wait loop runs under the `retry.enabled` master switch: with retries
disabled, no waits run either.

When a request fails with quota/subscription exhaustion (429s, usage limits), the
session waits for usage to come back: it pings the provider with exponential
backoff and jitter (1s doubling to a 5m ceiling) and resumes automatically when
the provider recovers. If the provider reports a reset time (Retry-After header
or "Try again in ~90 min" style text), the resume is scheduled exactly then
instead of pinging. Quick retries still run first for transient errors (5xx,
overload, network, and 404 routing blips); the wait loop takes over when they
are exhausted. Every wait shows attempts and the next check countdown in the
status line, and both abort bounds (`maxAttempts`, `maxWaitMs`) are hard stops:
waits never hang. When a reported reset time exceeds `maxWaitMs`, the wait gives
up immediately with an informative error instead of pinging pointlessly — raise
`maxWaitMs` to wait out long subscription windows.

When `pauseUntilReset` is on (the default) and such a reset is reported — e.g.
the ChatGPT-plan "Try again in ~7272 min" 429 — the session does not die
mid-task: it parks. The turn ends cleanly with a "parked until ..." status, the
park/resume transitions are recorded in the session log, and one durable
one-shot scheduled job (visible via `/cron`) wakes the session at the reset
time — or sooner when `maxPauseMs` caps the park. While parked the session
itself makes no model calls. The wake delivers an
in-context marker telling the model the pause happened and to continue the
interrupted task; that turn's single model call probes the quota. If the quota
is back, the task resumes with its context. If not, the session re-parks with
the newly reported reset, bounded by `maxPauseMs` per park and `maxParks` per
quota episode; when the budget is spent, it aborts exactly like the bounded
wait it replaced. Parks apply at the session level (subagents included), only
for quota failures with a provider-reported reset, and only when no backup
model took over; a `maxPauseMs` above 7 days is clamped. Set
`pauseUntilReset: false` to keep the pre-park behavior of failing immediately.

`providerBackupModel` routes failed turns to a user-defined backup model
instead of waiting while the primary is quota-blocked or unavailable. It is
disabled by default: with no setting, behavior is unchanged and requests never
silently switch models. When set, the retry status line shows an explicit
"retrying on backup model X" indicator, the switch is recorded in the session
log, and the session returns to the primary model automatically (the next turn
probes the primary again). If the backup reference cannot be resolved to an
available, authenticated model, the bounded wait runs instead.

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 3,
    "baseDelayMs": 2000,
    "provider": {
      "timeoutMs": 3600000,
      "maxRetryDelayMs": 60000,
      "waitForUsage": {
        "enabled": true,
        "baseDelayMs": 1000,
        "maxDelayMs": 300000,
        "maxAttempts": 30,
        "maxWaitMs": 900000,
        "pauseUntilReset": true,
        "maxPauseMs": 86400000,
        "maxParks": 8
      }
    }
  },
  "providerBackupModel": "anthropic/claude-opus-4-7"
}
```

### Diagnostics

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `requestTiming` | boolean | `false` | Log per-request provider timing phases to the diagnostic log (see [Development: Request timing](development.md#request-timing)); `PI_REQUEST_TIMING=1` also enables it |

### Message Delivery

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `steeringMode` | string | `"one-at-a-time"` | How steering messages are sent: `"all"` or `"one-at-a-time"` |
| `followUpMode` | string | `"one-at-a-time"` | How follow-up messages are sent: `"all"` or `"one-at-a-time"` |
| `transport` | string | `"auto"` | Preferred transport for providers that support multiple transports: `"sse"`, `"websocket"`, `"websocket-cached"`, or `"auto"` |

### Terminal & Images

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `terminal.showImages` | boolean | `true` | Show image type and dimensions in terminal |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when content shrinks (can cause flicker) |
| `terminal.programStatus` | boolean | `true` | Report working, waiting on you, done or failed to the terminal with [OSC 7501](https://mitchellh.com/writing/program-status-osc7501), for tab icons and inboxes such as Tern's |
| `terminal.notifyOnCompletion` | boolean | `true` | Send a desktop notification when an agent turn finishes |
| `terminal.notifyOnError` | boolean | `true` | Send a desktop notification when a turn fails after automatic retries |
| `terminal.notifyOnInput` | boolean | `true` | Send a desktop notification when a working agent opens an input dialog |
| `images.autoResize` | boolean | `true` | Resize images to 2000x2000 max |
| `images.blockImages` | boolean | `false` | Block all images from being sent to LLM |

Notifications use the terminal's OSC 9 or OSC 99 protocol, or BEL for other terminals.
Tmux uses DCS passthrough plus BEL. Zellij receives OSC plus BEL.
On Linux, BEL also uses `notify-send`, or `gdbus` if `notify-send` is unavailable, when a desktop session bus exists.
Set `PI_NOTIFICATIONS=off`, `0`, or `false` to disable all notifications.
Set `PI_NO_DESKTOP_NOTIFY=1` to disable only the Linux desktop fallback.

Tern receives no notifications while `terminal.programStatus` is on because OSC 7501 already signals run status.
When it is off, Tern receives only input notifications.
Warp receives no completion or error notifications while its CLI-agent protocol is active.
Notifications require a stdout TTY. Idle command dialogs and client-cancelled runs do not notify.
Error notifications wait for an active session action or retry chain to settle.
A context-overflow recovery that is retried or cancelled, by any client, sends no error notification.
A retry cancelled by another client still notifies an error.
An initial error outside an active session action notifies immediately; an automatic retry could still follow in that case.
An active-to-active action snapshot can drop a pending error notification. Quota-park heartbeat failures can each notify.

### Monty

`"monty": true` adds [Monty](monty.md) to the default tool list for new sessions. The default is `false`.
An explicit CLI or SDK tool list decides which tools are active, regardless of this setting.
For example, `--tools ipython,monty` enables both. `--no-tools` enables neither.
For standalone platform support, see [Monty](monty.md).

### Shell

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `shellPath` | string | - | Custom shell path (e.g., for Cygwin on Windows) |
| `shellCommandPrefix` | string | - | Prefix for every bash command (e.g., `"shopt -s expand_aliases"`) |
| `npmCommand` | string[] | - | Command argv used for npm package lookup/install operations (e.g., `["mise", "exec", "node@20", "--", "npm"]`) |

```json
{
  "npmCommand": ["mise", "exec", "node@20", "--", "npm"]
}
```

`npmCommand` is used for all npm package-manager operations, including installs, uninstalls, and dependency installs inside git packages. Use argv-style entries exactly as the process should be launched. When `npmCommand` is configured, git package dependency installs use plain `install` to avoid npm-specific flags in wrappers or alternate package managers.

Normally the package manager's global modules location is queried using `root -g`. As a special case, if the first element of `npmCommand` is `"bun"`, the modules location will instead be queried with `pm bin -g`.

### Agent Messaging

`agentMessageTransport` is a global-only, experimental setting. It defaults to
`"native"`; set it to `"cotal"` to opt in to durable mesh agent messages.
Project settings cannot enable it. Activation needs operator approval; after approval,
run `prime-agent restart` after changing it.
Cotal mode requires `mesh/mesh.json` and the private `mesh/signer.json` in the
agent home directory. Use `prime-agent mesh install` to set them up on macOS.
Missing or invalid mesh files refuse mesh messages; they do not fall back to native delivery.
Install, stop, status, doctor, due rotation and deletion of enrolled sessions require
Cotal CLI 0.202.6. `--mesh-home` is test-only.
To roll back, set `"agentMessageTransport": "native"` and run `prime-agent restart`.
Stored mesh messages wait on the broker; native mode does not deliver them.

A deliberately deleted RLM child's retained transcript cannot re-enroll on reopen,
so it cannot send or receive agent messages in Cotal mode. A bad committed ledger
blocks new enrollment and publication agent-wide, including top-level sessions.
See [Mesh agent messaging](daemon.md#mesh-agent-messaging) for claim restrictions,
missing-file behavior, locked replay cost and safe ledger recovery.

### Daemon

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `idleEvictionMinutes` | number or `"off"` | `90` | Idle threshold in minutes for whole-tree worker eviction and individual idle-child passivation; `"off"` disables both. |
| `kernelIdleShutdownMinutes` | positive number or `"off"` | `"off"` | Minutes before an idle Python kernel can save its state and stop. The next Python cell restores it. |
| `ipythonOutputSpill` | object | off | Global-only trial that saves large Python cell output in session artifacts. |
| `autoReload` | `"off"` or `"idle"` | `"off"` | Reload changed runtime files when daemon sessions are idle. |
| `agentMessageTransport` | `"native"` or `"cotal"` | `"native"` | Global-only agent message transport. Run `prime-agent restart` after changing it. |
| `agentMessageCanWait` | boolean | `true` | Global-only. Any value other than `true` makes new marked (`can_wait`) messages steer. Applies on the next settings re-read, normally in 1 to 5 minutes; no restart. |

`autoReload` reads only global settings; project settings and SDK overrides cannot enable it.
The daemon reads the file every 15 seconds, so changing this setting needs no `/reload`.
Invalid values or unreadable global settings disable automatic reload.
See [automatic runtime reload](daemon.md#automatic-runtime-reload) for timing and kernel-state limits.

`idleEvictionMinutes` is a global daemon policy and is read only from `~/.prime/agent/settings.json`. Set it to a positive number to configure the idle threshold.

`kernelIdleShutdownMinutes` is also read only from global settings. It applies to persistent sessions on macOS and Linux when the kernel runtime can verify that no work or child processes are still running. If the idle check or save fails, the kernel keeps running. At the save deadline, Prime Agent sends an interrupt and stops waiting. If a save hook ignores the interrupt, later cells can remain queued until it returns. It only forces the kernel to exit if the runtime has saved its state and committed to stopping but does not exit on its own. A cell already sent to a kernel that commits late gets a retry message. The next cell wakes the kernel and includes a restore notice that names values that could not be saved or restored. The setting is read when the session runtime is built. Changes apply after resuming the session or running `/reload`.

The global `ipythonOutputSpill` trial is off by default. Set `{"ipythonOutputSpill":{"enabled":true,"maxChars":6144,"sessions":["my-session"]}}` to try it in named persistent sessions. Omit `sessions` to include all persistent sessions. A non-array `sessions` value turns the trial off. `maxChars` must be a positive safe integer. Invalid values fall back to 6,144, and valid values above 65,536 are clamped to 65,536. Each cell reads the current settings, so changes apply to the next cell after settings reload.

If the text exceeds `maxChars` Unicode code points or hits the host truncation limit, Prime Agent saves it as UTF-8 under the session's artifacts directory before the first model request. The tool result includes a head and tail preview plus a path to open in another Python cell. Prime Agent redacts registered secrets before archiving. Prime Agent does not prune spill files. They stay with the session until you delete it.

The trial buffers up to 4,000,000 UTF-16 code units each for stdout and stderr. That is up to about 8 MB of text per stream per cell, plus memory for chunks and temporary copies during formatting and writes. The same archive limit applies to the trailing expression. The archive and the preview's path line name any streams cut at this limit. If the archive fails, the usual 65,536-character host limit per stream or expression still applies. The trial does not change limits within the Python runtime or on unattributed background output.

### Sessions

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `sessionDir` | string | - | Directory where session files are stored. Accepts absolute or relative paths, plus `~`. |

```json
{ "sessionDir": ".prime/agent/sessions" }
```

When multiple sources specify a session directory, precedence is `--session-dir`, `PRIME_AGENT_SESSION_DIR`, the legacy `PRIME_AGENT_CODING_AGENT_SESSION_DIR`, then `sessionDir` in `settings.json`.

### Model Cycling

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabledModels` | string[] | - | Model patterns for Alt+M cycling (same format as `--models` CLI flag) |

```json
{
  "enabledModels": ["claude-*", "gpt-4o", "gemini-2*"]
}
```

### Markdown

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `markdown.codeBlockIndent` | string | `"  "` | Indentation for code blocks |

### Resources

These settings define where to load extensions, skills, prompts, and themes from.

Paths in `~/.prime/agent/settings.json` resolve relative to `~/.prime/agent`. Paths in `.prime/agent/settings.json` resolve relative to `.prime/agent`. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `packages` | array | `[]` | npm/git packages to load resources from |
| `extensions` | string[] | `[]` | Local extension file paths or directories |
| `skills` | string[] | `[]` | Local skill file paths or directories |
| `prompts` | string[] | `[]` | Local prompt template paths or directories |
| `themes` | string[] | `[]` | Local theme file paths or directories |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands |
| `enableBuiltinSkills` | boolean | `true` | Load built-in skills shipped with prime-agent |
| `bundledSkills.websearch` | boolean | `true` | Load the built-in `websearch` skill |
| `enableBuiltinExtensions` | boolean | `true` | Load built-in extensions |
| `bundledExtensions.observationPack` | boolean | `true` | Archive large kept tool results after compaction |
| `bundledExtensions.herdrAgentState` | boolean | `true` | Report agent state when running inside Herdr |

Arrays support glob patterns and exclusions. Use `!pattern` to exclude. Use `+path` to force-include an exact path and `-path` to force-exclude an exact path.

Disable the built-in `websearch` skill while keeping normal skill discovery enabled:

```json
{
  "bundledSkills": {
    "websearch": false
  }
}
```

The built-in extension switches take effect on `/reload`. A non-boolean switch
logs one warning naming the field and uses its default. Disabling a built-in
keeps its archives and session entries. These switches do not disable user
extensions; `--no-extensions` disables built-ins and file discovery.
See [built-in extensions](extensions.md#built-in-extensions) for behavior and cutover.

#### packages

String form loads all resources from a package:

```json
{
  "packages": ["pi-skills", "@org/my-extension"]
}
```

Object form filters which resources to load:

```json
{
  "packages": [
    {
      "source": "pi-skills",
      "skills": ["brave-search", "transcribe"],
      "extensions": []
    }
  ]
}
```

See [packages.md](packages.md) for package management details.

## Example

```json
{
  "defaultProvider": "anthropic",
  "defaultModel": "claude-sonnet-4-20250514",
  "defaultThinkingLevel": "xhigh",
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000
  },
  "retry": {
    "enabled": true,
    "maxRetries": 3
  },
  "enabledModels": ["claude-*", "gpt-4o"],
  "warnings": {
    "anthropicExtraUsage": true
  },
  "packages": ["pi-skills"]
}
```

## Project Overrides

Project settings (`.prime/agent/settings.json`) override global settings. Nested objects are merged:

```json
// ~/.prime/agent/settings.json (global)
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 16384 }
}

// .prime/agent/settings.json (project)
{
  "compaction": { "reserveTokens": 8192 }
}

// Result
{
  "theme": "dark",
  "compaction": { "enabled": true, "reserveTokens": 8192 }
}
```
