# Prime Agent

Management network requests are off by default. See [Prime Agent privacy](docs/privacy.md) for what still connects and how to turn it off.

## Local development

From the repository root, run `node --version` and compare it with `.node-version`, ignoring only the leading `v`. Fork CI uses that file. Homebrew follows its `node` formula, not the file, so check that the formula matches the pin before upgrading. Homebrew cleanup can remove an old keg and break restarts that still use its Cellar path.

## Local daemon

Run `pi-agent` in an interactive terminal to open a hosted window. It starts the selected daemon if none is listening, or joins the one already running. Closing the window usually leaves the session running. You can also start it explicitly with `pi-agent daemon start`. It listens on `daemon/sdk-v1.sock` inside the private product home (`~/.pi-agent` by default, selected with `PI_AGENT_HOME`; socket mode `0600`), not on a TCP port.

To run or address another daemon, pass `--socket PATH` to any `daemon` command or set `PI_AGENT_DAEMON_SOCKET`. The flag wins over the variable, and the variable over the default socket. The socket's folder is that daemon's state folder: it is set to mode `0700`, holds `roster.json` and takes one daemon at a time, so give each socket a dedicated folder. A command that cannot reach the selected socket does not try another daemon. `list` and `status` show the daemon's name (`default` without a selection, otherwise the socket's file name without `.sock`) and socket; `status` reports `stopped` when nothing listens there. Put prompt text that contains a literal `--socket` after `--`.

For a local interactive session, use `pi-agent --session-dir PATH`, or `pi-agent --no-session` if you do not want to save it. A trusted project's `sessionDir` setting and options such as `--no-mcp` also keep a launch local. If a saved session's project folder is missing, the hosted launch, `/resume` and `/import` offer to fork into the current folder or cancel. They never relocate the original. To also get Pi's Continue choice, open the session file locally with `pi-agent --no-mcp --session PATH`. With a session ID from another project, a local launch offers only to fork. Print, JSON and RPC modes stay plain. A window sends its environment, as it is after `pi-agent`'s own startup, with each launch. A worker that this launch starts runs with it, so `PI_OFFLINE`, provider keys and other variables come from that shell, not from the daemon's. The daemon replaces the window's location variables (`PI_AGENT_HOME`, `PI_AGENT_CODING_AGENT_DIR` and the like) and `RLM_MAX_DEPTH` with its own. Joining a running or starting session, and `daemon attach`, change nothing. The daemon keeps the values in memory only: a worker restart or a later reopen uses them again, and `/new` and `/fork` copy them; `kill`, `delete` and a daemon restart drop them. A session without them, such as one made by `daemon create` or `rlm.create_session` (also when a window's session asks for it) or one reopened after a daemon restart, inherits the daemon's environment, including variables from the shell that started the daemon. `pi-agent` does not deliberately save or log the values, but tools, extensions and worker or provider error messages can show them.

Initial texts, `@file` arguments and images open hosted by default. The CLI checks the files in the launch folder before contacting the daemon. The worker reads them again after the window opens; if a file changed, it sends the new contents. If that read fails, the window stays open, shows the error, and returns the unsent texts to the editor without submitting any of them. Texts are submitted in order, without waiting for each answer. If you stop the session or a text is refused before all are submitted, the remaining texts return to the editor.

On close, connection loss or a committed move, the daemon deletes only a new, certainly unused launch draft. A named or selected session, fork, launch with input, second attachment or worker restart keeps the session. Admitted input, a saved entry (including one an extension writes at startup), a composer draft or pending work also keeps it. Extension shortcuts, terminal input listeners and custom editors can keep a draft when they handle a user's key. Background extension activity that saves nothing and admits no input does not keep an untouched draft. With Cotal, a session stays if the daemon cannot prove enrollment ownership. If cleanup fails after the file is removed, anything left is unavailable, as with `daemon delete`.

A session opened by `daemon create --session PATH` from a different folder cannot reopen through ordinary launch selectors, including `--continue`. Use the `pi-agent daemon attach ID` command in the refusal. If the saved folder is missing, launch offers a fork before checking the daemon; attach directly to keep using the existing session.

An older daemon without launch support refuses the launch without falling back to plain. Run `pi-agent daemon stop` for that socket, then launch again. An older daemon that does not take a window's environment refuses the launch with `invalid_command`; finish active work, then run `pi-agent restart`. A window refuses to send its environment when the socket or its folder is not yours, or when the folder is open to group or others; the daemon makes that folder private when it starts. The window does not check the folders above it. Do not put the socket, or a relocated `PI_AGENT_HOME`, below a folder where other users can replace entries: another user could then receive the environment, including provider keys.

If launch fails after writing a transcript, the transcript can remain, including a fork's copied history and any mesh enrollment. The failed session is not listed. After a committed window is lost, the session stays running and listed unless it qualifies as an unused draft. Model, thinking and name options already applied to it stay. If another daemon takes the requested name in the meantime, a new model and thinking level can stay without the name. Check `pi-agent daemon list` before launching again. A detached session hosted in its saved folder can reopen by ID or file. A mesh ID already registered here for another transcript is refused before writing; two simultaneous launches with the same new ID in different folders can race, leaving the later transcript if enrollment fails.

```sh
pi-agent daemon create --name lead --model provider/model "First prompt"
pi-agent daemon wait ID
pi-agent daemon prompt ID "Next prompt"
pi-agent daemon attach ID_OR_NAME
pi-agent daemon list
pi-agent daemon status
pi-agent daemon kill ID
pi-agent daemon delete ID
pi-agent daemon restart ID
pi-agent daemon stop
pi-agent restart
```

Use the `activeSessionId` returned by `create` for `ID`. `prompt` reports admission; `wait` returns the last answer when no run is active, even if inputs are suspended or queued for a later turn. On a controlled supervisor stop or worker restart, the worker aborts the current turn, saves admitted local input that is not yet in the transcript, and saves a final Python kernel snapshot. If that save fails or the worker exits before it confirms the close, `kill`, `restart` and `daemon stop` close the session and return the error. Run `kill` or `restart` again to finish. Variables changed since the last saved snapshot are lost. After a failed or partial restore, closing without a user cell leaves the original files untouched. If the old payload still exists at the first save after a user cell is sent, the save copies it and any manifest still present to the announced recovery folder before replacing the live files. If that copy fails, the save fails. Correct the reported storage error before trying to save again. If a session does not close within the time limit, the daemon terminates it and these commands return an error, because unsaved variables may be lost. Reopening the session submits those held inputs in order, once each. Pi prepares held user inputs again on reopen, so input handlers and prompt templates run again for them. A user stop survives a worker crash or reopen. Held work resumes only after a new user prompt passes input preparation without being handled by an extension. If saving the stop fails, the current worker still cancels and pauses the session, but reports the error. An unexpected worker exit can drop memory-only input. A crash during recovery can also drop a held input, but will not replay it twice. `list` shows a dead worker as stopped. The next request or supervisor start reopens the session. `kill` removes it from the startup roster but keeps its transcript and held inputs. When `create --session PATH` reopens it, those inputs run, subject to the same pause rule. Except for `kill` and `restart` after a close error, do not resend a command whose result is uncertain; inspect the transcript first.

If a recovered prompt cannot run because its model or credentials are unavailable, the worker saves the prompt and an error reply in the transcript without starting a run. If a held-input file is invalid, the worker moves it to `<transcript>.held-inputs.json.rejected`, with a unique suffix if that name already exists. Diagnostics for rejected files and other recovered-input failures go to the supervisor’s stderr, which `pi-agent daemon start` discards.

`pi-agent restart [--force] [--socket PATH]` replaces the whole daemon with the installed build, using the shell you run it from; `daemon restart ID` replaces only one worker. It drops the environments that windows sent, so the sessions it reopens use that shell's. It lists the sessions, warns, and asks before it stops anything; `--force` skips the question, which is required without a terminal. Active turns are cut off and attached windows close, so finish open questions first: closing can lose a waiting prompt or save a refusal you did not give. After the new daemon has tried to reopen every session, it reports each one and exits 1 if any did not reopen; it waits while a session's startup question is open. It is refused from inside the daemon it would restart, and where this cannot be checked, as on systems without `ps` or in a `docker exec` shell; run it from a terminal outside the daemon. Because `restart` is now a command, `pi-agent restart the server` is a usage error; quote a prompt that starts with that word, as in `pi-agent "restart the server"`. Quoting does not help a prompt that is only `restart`: use `pi-agent -- restart`.

Global `httpProxy` fills unset `HTTP_PROXY` and `HTTPS_PROXY` variables at daemon start and in each window's own startup, so a worker that a window starts gets the setting when its shell has no value. Existing environment values win; restart the daemon to change the values that it passes on itself. Pi's proxy dispatcher starts in a worker only with its first window. Before then, requests use the inherited environment only where the client honors it, such as Node with `NODE_USE_ENV_PROXY=1`.

Hosted sessions load global resources, including Prime’s built-in Python extension, and context files such as `AGENTS.md` in the working directory and its parents. An interactive launch uses Pi’s trust chooser for the selected project when needed. Running sessions keep their existing trust. Normally a launch into one asks nothing and joins it, even if the saved decision for the project differs. A launch can still arrive with its own decision, for example because the project's `sessionDir` setting needed one first. If that decision is not to trust the project and the session is running trusted, the launch is refused before the session gets any input. It does not change saved project trust. Use `pi-agent daemon attach ID` to join it anyway. Other worker starts evaluate native headless trust (`ProjectTrustStore`, global `project_trust` hooks, and `defaultProjectTrust`) before loading project settings, extensions, skills (including `.prime/agent/skills` and ancestor `.agents/skills`), prompts, themes, `SYSTEM.md` and `APPEND_SYSTEM.md`. Untrusted projects — including workspaces with no project resources at session open (resources added later load only after the session is reopened, or in a new session) — load no project resources and execute no project extension code. When a folder has no resources that the trust check counts, a saved approval does not make it trusted at open or on reload. `--approve` explicitly trusts it; `--no-approve` keeps it untrusted.

A hosted extension cannot replace its session through the ordinary extension new, fork or switch callbacks. The daemon refuses before disturbing the current session.

A daemon worker holds the writer lease for its transcript. After a supervisor crash, startup waits briefly for the old worker to release its lease. If the lease stays held, the session reports `session_already_active`. A later request reopens the session after the release. With Cotal, a stored message can also reopen the root on the broker’s next delivery attempt. If the old worker still holds the lease after the delivery attempt’s short wait, the message waits for another broker attempt, which can take up to the broker’s ack wait. A CLI session outside the daemon takes no lease; a new saved one records `rlmDepth: 0` in its header. The ordinary Prime CLI refuses to open a transcript for writing while the worker holds it.

### Attach a terminal window

Run `pi-agent daemon attach ID_OR_NAME` from an interactive terminal. The worker runs the full Pi interface and keeps the session's only transcript writer. The window relays keys and draws the worker's output. Use Escape to stop the current run and hold pending input. Use `/quit` or Ctrl+D with an empty editor to close only the window. The worker keeps running, and an ordinary open dialog, draft and pending input remain available on reattach. If the worker restarts, reopen the window; it does not resend input.

Hosted workers skip automatic release and package update checks and the startup model catalog refresh to avoid background network requests; `/model` still refreshes when network access is enabled.

In a hosted window, pasting a clipboard image inserts its temporary path and attaches the image when you send the draft with that path still in it. Plain Pi inserts the path only.

Terminal output can queue up to 64 MiB of encoded data at each relay hop. The socket leaves room to explain why it closed. A repaint that exceeds the limit closes the window, not the session. For a large transcript, set `"tuiMode": "fullscreen"` in the session's settings before starting its worker. Fullscreen sends only the visible portion of the transcript, rather than replaying the whole regular-mode scrollback.

The worker uses the session's loaded settings and themes, including themes loaded through the `themes` setting. A missing theme shows a warning and falls back to the system theme. Reattaching does not reload settings. `/reload` picks up an edited theme setting only if no theme was chosen in that session or set at launch with `--use-theme`. Reattaching during an active turn does not restore the progress indicator until the next turn or compaction starts; detaching during a turn can leave it on.

The window supports `/new`, `/resume ID_OR_NAME`, `/fork [ENTRY [before|at]]`, `/import PATH`, and `/name NAME`. Use `/resume` to switch to another session of the same daemon. `/new`, `/fork` and `/import` move the window to another hosted session; `/import` opens the original file in place. `/name` renames the current session.

Once a move starts handing over to the target, the window discards ordinary keys until its terminal is ready. A displayed startup question still accepts answers. Ctrl+C closes only the window while an attachment is opening and until its terminal is ready, even when a startup question is shown or a move was refused. Keys already accepted by the source stay in order before it hands off its draft. A full source input queue can prevent pending keys from being applied. The window does not resend input after a disconnect or park timeout.

The target must accept the draft before the window moves. If the move fails, the source and target keep their own drafts, and other dialogs open in the source keep waiting. Losing the window during a move cancels the question asked by the move's before-switch or before-fork handler and any startup question the target is showing. If a new target opened, it may remain hosted. If the source worker takes too long to hand off its draft, the window closes and the session keeps running. A target worker crash after the move can lose the moved draft. If either draft changed during the move, a copy can remain in the source after success or in the target after failure. In a failed move, the target copy can contain an image path without its image.

The session picker can rename a transcript through its owner or under a transcript lease. It refuses to delete any transcript on the daemon roster, even if its worker is stopped. Use `pi-agent daemon delete` for an eligible hosted root. Delete refuses sessions without their own mesh enrollment and sessions created with a new `--session-id` (their transcript ID differs from the daemon’s active ID). For an unhosted transcript, the picker uses Pi's ordinary delete action after taking the lease.

### Stop or delete a session

Use `kill ID` to stop hosting a session and remove it from the startup roster without deleting its transcript. **`delete ID` permanently removes the transcript.** It also removes the session's broker enrollment, mesh directory entry, local enrollment file, and startup roster entry. Use the exact root ID, not a name. Delete refuses without Cotal ownership proof, while a window is attached, or if the root has children that are still present or awaiting cleanup. It cannot delete another daemon's session or a transcript that fails the owned-root checks, such as an imported or forked session. If delete reports `delete_incomplete`, the transcript may already be gone. Read the error before trying again.

Delete does not remove `<transcript>.held-inputs.json`, `<transcript>.artifacts/scheduled-jobs.json`, `<transcript>.rlm-children.json` (which can hold names, labels, and answer previews of deleted children), or the Python snapshot and manifest at `<agent folder>/session-artifacts/<session ID>/kernel-state.dill` and `kernel-state.json`. It also keeps `kernel-state.dill.unrestored-*` recovery folders in that directory.

A daemon session can use `rlm.spawn`, `rlm.list_subagents`, `rlm.collect`, `rlm.delete_subagent`, `rlm.find_models` and `rlm.progress_note` from Python. A depth-0 daemon session can also use `rlm.create_session` to start an independent root. Retained children and their results reopen with their parent. Deleting a child removes it from the roster, but the parent can still collect its cancelled result by ID. Outside the daemon, these calls have no host handlers; the Python REPL and `bash()` still work. Unlike fork `main`, standalone Prime sessions on this branch do not host child agents.

A daemon session gets one completion notice when a background `bash()` command ends unread. If the session is idle and unpaused, the notice starts a turn. Reading the finished handle before delivery withdraws the notice. A paused session keeps an undelivered notice until you resume, but a daemon or worker restart drops it.

If a child ledger is quarantined, fix the `.rejected` file (or its suffixed copy) and rename it back to `<transcript>.rlm-children.json`. To start with an empty roster, write `{"version":1,"children":[]}` to that path instead. An empty roster leaves the old child directories on disk but removes their link to the parent.

### Recurring checks

`rlm_heartbeat` runs a prompt on a recurring schedule in a daemon session. A schedule is an interval such as `every 5m` (at least 10 seconds), a cron expression, or `@hourly`, `@daily`, `@weekly` or `@monthly`. Cron expressions use five numeric fields and the local time zone:

- When both the day of the month and the weekday are set, the job runs on either one. A field that starts with `*`, such as `*/2`, does not count as set.
- The next run is searched nine years ahead, which covers every leap day. A date that does not occur in that time, such as February 31, is refused.
- A step follows only `*` or a range. A second `/` in a part or a second `-` in a range is refused.
- When the clock goes back, a job for every hour also runs in the repeated hour. Other jobs run once.
- When the clock goes forward, a job for every hour has no extra run. Other jobs with one or more runs in the skipped hour run once right after it.
- If the next run of a job cannot be computed, a run that is already due can still start. Then the job stops, and other jobs continue. A job with a missing or unreadable saved next time also does not run. A jobs file that does not match its format is still moved aside as a whole.

`rlm_heartbeat.list` shows such a stopped job as active, with no next run time and the reason in `last_error`, followed by any earlier error. The reason appears when the job has no claimed run in the jobs file. Saving the result of a run clears its claim, which can happen before the model finishes. The reply to an update shows the reason too if the job is still active and cannot run. It is not saved, and nothing announces it.

### Agent message transport

The daemon defaults to Cotal. Prime pins `@cotal-ai/core` to `0.202.8` and tests it with the matching `cotal-ai` CLI package. Install that version of `cotal` on `PATH` and configure an existing local mesh under `mesh/` in the agent folder. Set `"agentMessageTransport": "native"` in the agent folder's `settings.json` to use same-daemon family delivery without opening a broker connection. Native mode refuses name-only and cross-daemon sends.

The supervisor decides once at startup. If the Cotal CLI or mesh configuration is missing, `daemon start` and `daemon status` report why native mode is active until restart. If the mesh is configured but refuses the connection, `daemon status` reports the error and sends fail without trying native delivery. A `stored` receipt means the broker stored the message, not that the recipient read it. Do not automatically resend if storage is uncertain. If a session’s first enrollment fails for a reason other than mesh claim contention, repair the mesh and restart the session or daemon to enroll again.

Cotal uses the last published directory name, which can be stale while a session is stopped or killed or after its transcript is renamed offline. A displayed title is not a guaranteed reply address; use the session ID to address a specific session.

The no-off-machine guarantee applies only to a trusted standalone local broker. A clustered broker can announce peers that the client may dial on reconnect. Clustered and mixed-version meshes are not validated.

The daemon downloads nothing. `pi-agent mesh install` is planned for a later stage.

## Python tool

The `ipython` tool requires [uv](https://docs.astral.sh/uv/getting-started/installation/) to set up its Python runtime. Run:

```sh
pi-agent kernel setup
```

This creates `kernel-venv` in the private product home, not the shared agent folder, and installs discovered user local Python skills (`pyproject.toml` + `src/<import_name>/__init__.py` or `<import_name>/__init__.py`) editable into `kernel-venv` with locked runtime package versions held as constraints. `kernel setup` does not install project skills. Trusted project Python skills are added directly to `sys.path` when the kernel starts (before saved variables are restored): each skill's `src/` directory, or the skill directory for a flat layout, is placed right after `site-packages` and Prime's runtime root, ahead of editable user skills' `.pth` paths, so runtime packages win over project skills and trusted project skills win over editable user skills of the same name. Untrusted projects add no paths. Project skills' packages and console scripts are not installed, declared versions are not checked, and a missing package raises Python's normal `ModuleNotFoundError`. A skill that needs another package goes in the user's own skills folder, followed by `pi-agent kernel setup`. Prime does not install the runtime or skills when a session starts; importing an uninstalled declared user skill raises `ModuleNotFoundError` with the setup command.

Inside `ipython` cells, Python can list and call other session tools through `await rlm.tools.list()` and `await rlm.tools.call(name, args)` (or `await rlm.tools.<name>(...)`). Nested calls run through pi's native tool executor with schema validation, approval hooks, nested traces, and per-cell cancellation when the cell ends or aborts. Non-text image blocks returned by nested tools are marked as `[image omitted: <mimeType>]`. A cell waits only for connecting MCP servers it names (`mcp__<server>...`); `tools.list()` waits for all connecting servers. A tool name from a variable or built at run time does not wait and can fail while its server is still connecting, so call `await rlm.tools.list()` in an earlier cell first.

If you set `PI_AGENT_KERNEL_VENV`, use an absolute path to a folder only Prime uses. Setup uses `uv sync` in exact mode, which removes packages outside the locked runtime from an existing environment before reinstalling global Python skills. A relative path resolves against the process working directory. `~` expands to the current home.

Setup installs the Python runtime from the installed `@peterkc/prime-agent` package in editable mode, so the environment points to that package's runtime files. After updating `pi-agent`, rerun `pi-agent kernel setup` to sync its runtime and dependencies. An older runtime can still start without an error if its protocol version matches.

With the standalone `pi-agent` binary, setup installs from the `runtime/` folder beside the executable instead. Keep that folder in place, and rerun `pi-agent kernel setup` after you move or replace it.

To use an existing compatible Python interpreter instead, set `PI_AGENT_KERNEL_PYTHON`. Install any user Python skills into that interpreter directly (or unset `PI_AGENT_KERNEL_PYTHON` and run `pi-agent kernel setup`).

### Python MCP

Use `await rlm.mcp.list_tools("server")` or `await rlm.mcp.call_tool("server", "tool", arguments)` with a configured server from `mcp.json` or an extension calling `pi.registerMcpServer(...)` (`mcp.json` takes precedence on name or namespace collisions). The helper uses pi's stored OAuth access token or configured HTTP headers. For `mcp.json` entries, headers, stdio `env`, and OAuth `clientSecret` resolve `${NAME}` and `!command` references natively (resolved asynchronously off the event loop so expiring `!command` tokens refresh on reconnect/reload). For extension-registered entries, Python `rlm.mcp` sends `headers`, `env`, and `oauth.clientSecret` verbatim without reference expansion or escape decoding (note: pi's native MCP transport keeps upstream reference expansion for extension registrations). Use pi's own MCP tools for provider logins (`auth.provider`).

For stdio, use absolute paths for `command` and `cwd` if they depend on the session directory. The Python helper does not expand `~` in the command, arguments or working directory. Relative `cwd` resolves against the kernel's current working directory, which a cell can change.

### MCP event watches

The agent can watch an MCP server for changes with the `watch_mcp_event` tool. The tool appears only while a connected server supports it: a stdio server that speaks MCP protocol 2026-07-28 and offers [MCP Events](https://modelcontextprotocol.io/extensions/events/overview) with poll delivery.

`discover` lists a server's event types, `start` watches one, `list` shows the open watches, and `stop` ends one. A watch reports once, then ends. To keep watching, the agent must start it again. A change that is already there at the first poll is the result of `start`. A later one arrives as a message, and in an idle session it can start a turn.

Limits:

- Only the first batch, up to 20 events, is reported. Changes that reverse between two polls can be missed.
- A lost connection ends a watch with one notice. Reconnect the server with `/mcp reconnect <server>`, then start the watch again. It continues from its last position.
- If one watch has reported a lost connection and the server is reconnected, its other watches that had not noticed the loss end without a message. They start from now.
- Reconnecting, disabling or hiding a server ends its running watches without a message and forgets their positions. The position of a watch that already reported is kept for the next start.
- Reload, restart and closing the session end watches without a message and clear all positions. Watches and positions live in memory only.
- An active watch keeps retrying, at most once a second, while its server answers with a timeout or an internal error. Only `list` shows the error. During `start`, the same error ends the watch and is the result of `start`.
- A one-shot run (`pi-agent -p`) does not wait for an open watch.
- A reply with more than 20 events or 20 KiB of data ends the watch with an error instead of a report. For a server error message over 20 KiB, only the error code is shown.

## Python kernel limits

Each runtime owns its Python kernel, even when two runtimes share a session ID. A controlled daemon stop takes a final snapshot before it releases the session.

**Project Python skills:** Packages and console scripts of project skills are not installed, and declared versions are not checked. A project skill can run without installation only when the packages it imports are already in the kernel environment; a missing package raises Python's normal `ModuleNotFoundError`. A skill that needs another package goes in the user's own skills folder, followed by `pi-agent kernel setup`.

**External SIGINT without a daemon:** Sending `SIGINT` to an interactive Prime Agent process runs pi's normal graceful shutdown and flushes the final Python kernel snapshot before exiting (while Ctrl+Z suspend continues to ignore `SIGINT` until `SIGCONT`). Non-interactive runs without a daemon still rely on `SIGTERM` for graceful shutdown and snapshot flush.
