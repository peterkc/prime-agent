# Prime Agent

Management network requests are off by default. See [Prime Agent privacy](docs/privacy.md) for what still connects and how to turn it off.

## Local development

From the repository root, run `node --version` and compare it with `.node-version`, ignoring only the leading `v`. Fork CI uses that file. Homebrew follows its `node` formula, not the file, so check that the formula matches the pin before upgrading. Homebrew cleanup can remove an old keg and break restarts that still use its Cellar path.

## Local daemon

Start a supervisor with `pi-agent daemon start`. It listens on `daemon/sdk-v1.sock` inside the private product home (`~/.pi-agent` by default, selected with `PI_AGENT_HOME`; socket mode `0600`), not on a TCP port.

```sh
pi-agent daemon create --name lead --model provider/model "First prompt"
pi-agent daemon wait ID
pi-agent daemon prompt ID "Next prompt"
pi-agent daemon list
pi-agent daemon status
pi-agent daemon kill ID
pi-agent daemon restart ID
pi-agent daemon stop
```

Use the `activeSessionId` returned by `create` for `ID`. `prompt` reports admission; `wait` returns the last answer when no run is active, even if inputs are suspended or queued for a later turn. On a controlled supervisor stop or worker restart, the worker aborts the current turn, saves admitted local input that is not yet in the transcript, and saves a final Python kernel snapshot. Reopening the session submits those held inputs in order, once each. Pi prepares held user inputs again on reopen, so input handlers and prompt templates run again for them. If the user stops a session, its held inputs and broker-held follow-ups stay paused after a controlled reopen until a new prompt. An unexpected worker exit drops admitted input that did not reach the transcript; a crash during recovery may also drop a held input, but will not replay it twice. `list` shows a dead worker as stopped. The next request or supervisor start reopens the session. `kill` removes it from the startup roster but keeps its transcript and held inputs. When `create --session PATH` reopens it, those inputs run, subject to the same pause rule. Do not resend a command whose result is uncertain; inspect the transcript first.

If a held-input file is invalid, the worker moves it to `<transcript>.held-inputs.json.rejected`, with a unique suffix if that name already exists. Diagnostics for rejected files and recovered-input failures go to the supervisor’s stderr, which `pi-agent daemon start` discards.

Hosted sessions load global resources, including Prime’s built-in Python extension, and context files such as `AGENTS.md` in the working directory and its parents. They skip resources from the project: settings, extensions, skills (including `.prime/agent/skills` and ancestor `.agents/skills`), prompts, themes, `SYSTEM.md` and `APPEND_SYSTEM.md`.

If a global extension tries to create, fork or switch sessions, the hosted root becomes unusable until you restart it.

A daemon worker holds the writer lease for its transcript. After a supervisor crash, startup waits briefly for the old worker to release its lease. If the lease stays held, the session reports `session_already_active`. A later request reopens the session after the release. With Cotal, a stored message can also reopen the root on the broker’s next delivery attempt. If the old worker still holds the lease after the delivery attempt’s short wait, the message waits for another broker attempt, which can take up to the broker’s ack wait. A CLI session outside the daemon takes no lease and creates no `rlmDepth` header. Do not use `--session` or `-c` outside the daemon to write a hosted transcript. Interactive attach is planned for stage 2c.

A daemon session can use `rlm.spawn`, `rlm.list_subagents`, `rlm.collect`, `rlm.delete_subagent`, `rlm.find_models` and `rlm.progress_note` from Python. A depth-0 daemon session can also use `rlm.create_session` to start an independent root. Retained children and their results reopen with their parent. Deleting a child removes it from the roster, but the parent can still collect its cancelled result by ID. Outside the daemon, these calls have no host handlers; the Python REPL and `bash()` still work. Unlike fork `main`, standalone Prime sessions on this branch do not host child agents.

If a child ledger is quarantined, fix the `.rejected` file (or its suffixed copy) and rename it back to `<transcript>.rlm-children.json`. To start with an empty roster, write `{"version":1,"children":[]}` to that path instead. An empty roster leaves the old child directories on disk but removes their link to the parent.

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

This creates `kernel-venv` in the private product home, not the shared agent folder. Prime does not install the runtime when a session starts.

If you set `PI_AGENT_KERNEL_VENV`, use an absolute path to a folder only Prime uses. Setup uses `uv sync` in exact mode, which removes packages outside the locked runtime from an existing environment. A relative path resolves against the process working directory. `~` expands to the current home.

Setup installs the Python runtime from the installed `@peterkc/prime-agent` package in editable mode, so the environment points to that package's runtime files. After updating `pi-agent`, rerun `pi-agent kernel setup` to sync its runtime and dependencies. An older runtime can still start without an error if its protocol version matches.

To use an existing compatible Python interpreter instead, set `PI_AGENT_KERNEL_PYTHON`.

### Python MCP

Use `await rlm.mcp.list_tools("server")` or `await rlm.mcp.call_tool("server", "tool", arguments)` with a configured server. The helper uses pi's stored OAuth access token or a literal `Authorization` header. Use pi's own MCP tools for provider logins or for config references such as `${NAME}` or `!command` in headers and stdio environment values. Python refuses these references instead of sending them. The Python bridge also refuses to refresh an OAuth client secret that uses a reference. Use pi's `/mcp` to renew that sign-in.

For stdio, use absolute paths for `command` and `cwd` if they depend on the session directory. The Python helper does not expand `~` in the command, arguments or working directory. Relative `cwd` resolves against the kernel's current working directory, which a cell can change.

## Python kernel limits

Each runtime owns its Python kernel, even when two runtimes share a session ID. A controlled daemon stop takes a final snapshot before it releases the session.

**External SIGINT without a daemon:** Sending `SIGINT` to a standalone Prime Agent process ends it without a final Python kernel snapshot. A first `SIGTERM` in a running mode follows pi's normal shutdown and allows the final snapshot to flush.
