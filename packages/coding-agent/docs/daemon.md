# Daemon Architecture

Prime Agent runs each active root session tree in its own process. The daemon is internal infrastructure: interactive, print, JSON, RPC, piped-stdin, and `--no-session` describe client behavior and retain their public I/O contracts.

## Repository daemons

Inside a Git repository, session commands use that repository's daemon by default.
Subfolders and linked worktrees share the main checkout's daemon. Submodules use their own daemon.
Outside a repository, the default remains the shared daemon.

The repository socket is `<defaultDaemonSocketDir()>/<name>-<checksum>.sock`.
The name comes from the repository folder. The checksum is POSIX `cksum` of its absolute path.
Sessions are saved in `<root>/.prime/agent/sessions`, with artifacts in the sibling `session-artifacts` folder.
For a root named `.prime`, these folders are `<root>/agent/sessions` and `<root>/agent/session-artifacts`.
Existing saved sessions elsewhere are not moved.

The CLI creates both folders and adds root-anchored entries to Git's local exclude file when needed.
It warns and continues if a folder cannot be ignored. Ignore rules do not affect files already tracked by Git.

`--daemon-socket <path>` selects another daemon and disables repository routing.
`--session-dir <path>` also disables repository routing, keeping the shared daemon unless an explicit socket is given.
`--no-session` keeps the existing non-daemon behavior.
With no repository daemon listening, `list` and `sessions` report no active agents without starting a daemon.
`list --all` still requires a running daemon.

## Custom socket lifetime

If a client starts a daemon on a custom socket, the daemon exits after 30 quiet minutes.
A connected client, a worker, running work, or an active scheduled job resets or prevents the countdown. A paused job does not block it.
The daemon stays up if it cannot verify schedule coverage, has opened a session outside its default session family, or uses Cotal mesh messaging.

To keep a custom daemon running, leave a client connected or start the daemon explicitly with `prime-agent --mode daemon --daemon-socket <path>`. If a client replaces a stale-version daemon on a custom socket, the replacement exits when idle.
The shared default daemon and repository daemons do not exit when idle.
An in-process restart, including `prime-agent daemon restart`, keeps the policy; the package update coordinator's restart does not.

## Daemon environment

A repository daemon loads its root's direnv settings when it starts.
It loads them after the supervisor holds its socket lease and before it listens.
A daemon without a known root, or a root without direnv, starts with the environment it was given, as before.

The supervisor knows its root when its socket is that repository's socket.
It checks its own folder first. If that folder is not the root, it finds the Git repository that contains the folder, the same way a window does.
A daemon started from a subfolder therefore still finds its root.
The root lookup runs `git` through `PATH` before the `.envrc` allow check, just as windows run `git` through `PATH` before they launch a daemon.
`prime-agent restart` runs each restart in the daemon's saved folder. Without a saved folder, it uses the root the live daemon reports when that folder exists, and otherwise the caller's folder.

The daemon does not search `PATH` for direnv. On Windows it does not load direnv, even if `PRIME_AGENT_DIRENV` is set.
On macOS and Linux a non-empty `PRIME_AGENT_DIRENV` must point to an executable regular file by absolute path. The daemon follows symbolic links.
If the path is invalid, the daemon logs `PRIME_AGENT_DIRENV invalid` and does not try other locations.
Set this to the real direnv binary, not a mise or asdf shim that picks a version based on files in the current folder. With mise, use the path from `mise which direnv`.

When `PRIME_AGENT_DIRENV` is unset or empty, the daemon takes the first executable regular file named `direnv` in these folders. It follows symbolic links here too.

1. `/opt/homebrew/bin`
2. `/usr/local/bin`
3. `<account home>/.nix-profile/bin`
4. `/etc/profiles/per-user/<account name>/bin`
5. `/nix/var/nix/profiles/default/bin`
6. `/run/current-system/sw/bin`
7. `/usr/bin`

The per-user folders use the home and account name that the runtime's `os.userInfo()` reports. Node reads them from the operating system account. The Bun build of Prime Agent reads them from `HOME` and `USER`.
The daemon skips any folder that is not an absolute path, such as one built from an empty or relative home. It skips `/etc/profiles/per-user/<account name>/bin` when the name is empty, is `.` or `..`, or contains a path separator. If the account lookup fails, the daemon skips both per-user folders.
Trust the install folders and their link targets, as well as the environment that starts the daemon. Some of those folders are writable by your own account.
A window, a restart from a session, or a replacement supervisor can pass on `PRIME_AGENT_DIRENV`. An allowed `.envrc` that sets it in a hooked shell can therefore choose the binary, including for other repositories restarted from that session.

The load requires direnv 2.33.0 or later for `status --json`.
Both commands run in the root with `PWD` set to the root:

1. `direnv status --json` must report `<root>/.envrc` as the found file, with an allowed state.
2. `direnv export json` runs as a forced first load. Its input is the daemon's environment without `DIRENV_FILE` and `DIRENV_WATCHES`.
   direnv then reverts the changes the starting shell recorded in `DIRENV_DIFF`, evaluates the root's `.envrc`, and prints the difference.
   A value that the starting shell changed after its own direnv load is set back to the repository's value.

The daemon applies the result to its own environment. A null value unsets the name.
Each command has a 10-second limit and a 1 MiB limit on standard output. The daemon discards direnv's error output.
On macOS and Linux each command runs in its own process group.
The load waits for direnv to exit, not for processes that `.envrc` leaves running. Those processes keep running with direnv 2.38.1 or later. Older versions can wait for them until the export times out.
If a limit is reached, the daemon stops, or the socket lease is lost before direnv exits, the group gets SIGINT and then SIGKILL. Late output is ignored.

The daemon ignores changes to these names in the direnv export. It logs their names, never their values:

- `PRIME_AGENT_CODING_AGENT_DIR`, `PRIME_AGENT_SESSION_DIR` and `PRIME_AGENT_CODING_AGENT_SESSION_DIR`
- every name that starts with `PRIME_AGENT_INTERNAL_` or `RLM_`
- `HOME`, `TMPDIR`, `TMP` and `TEMP`
- `PRIME_AGENT_DIRENV`

Other `PRIME_AGENT_` settings, such as `PRIME_AGENT_TELEMETRY`, apply like any other name.
direnv's own `DIRENV_*` names are applied as returned.

Repository values are defaults for new sessions. Window values win for each name.
A worker starts from the daemon's environment, then takes the values the window or parent session sends, then the fixed worker variables.
So a name the window sends, such as `PATH` or a provider key, keeps the window's value. Every other name gets the repository value.

At start, the supervisor writes one line to the daemon's log, `<agentDir>/logs/<socket file name>.<hash>.log`, and to the shared diagnostic log, `<agentDir>/logs/agent.jsonl`:

```text
Repository environment: <result> (<time>ms); changed=[...] ignored=[...]
```

`changed` and `ignored` list names only. On success, `<result>` is `direnv loaded`, or `direnv pending approval` when `DIRENV_REQUIRED` is still set.
direnv 2.38.1 added `require_allowed`, which can leave `DIRENV_REQUIRED` set.
In every other case the daemon applies nothing, starts normally, and logs one of these results:

| Result | Meaning |
| --- | --- |
| `no known root` | The supervisor could not confirm its repository root. |
| `direnv not loaded on Windows` | With a known root, Windows skips direnv before checking `DIRENV_DISABLE`, `.envrc` or any executable. |
| `DIRENV_DISABLE set` | `DIRENV_DISABLE` is `1` or `true`. |
| `no .envrc in root` | The root itself has no `.envrc`. A file in a parent folder does not count. |
| `PRIME_AGENT_DIRENV invalid` | The non-empty setting did not name an executable regular file by absolute path. |
| `direnv not found; set PRIME_AGENT_DIRENV` | The setting was unset or empty, and none of the install folders held an executable `direnv`. |
| `status names another file` | direnv found a file other than `<root>/.envrc`. |
| `file not allowed` | The `.envrc` is not allowed, or it is denied. Run `direnv allow` in the root, then restart the daemon. |
| `invalid status`, `invalid export` | The command's output does not have the expected form. |
| `status: <reason>`, `export: <reason>` | The command failed: `could not run command`, `unsuccessful exit`, `timed out`, `output limit exceeded` or `invalid JSON`. `invalid JSON` means the command exited successfully but did not return JSON, including empty status output. For `status: invalid JSON`, direnv may be too old. Nothing from a failed run is used. |
| `cancelled` | A stop signal arrived, or the socket lease was lost, during the load. |

A stop signal (SIGINT, SIGTERM, or SIGHUP on POSIX) during the load cancels the command, and the daemon exits without listening.
SIGTERM also stops any workers loaded from saved descriptors without archiving their sessions or cancelling their schedules. This includes saved client-owned sessions.
After the next daemon start, heartbeats and scheduled jobs can resume when you open the session or when a due job wakes it. A due job can wake a session only if its file is directly in the sessions root. For sessions stored elsewhere, heartbeats and scheduled jobs wait until you open the session.
SIGINT and SIGHUP leave workers running for handoff.
If the supervisor loses its socket lease during the load, it ignores the result and does not listen.

### Changes after start

If the start load succeeded and left no `DIRENV_REQUIRED` value, the daemon checks for changes every 15 seconds, regardless of `autoReload`.
It skips a check if the previous one is still running.
Each check uses the same direnv executable selected at start.
It checks that the root's `.envrc` is still allowed, then asks direnv to export changes using the daemon's current environment.
If the watched files have not changed, direnv returns no changes and the daemon keeps its current values.

A successful change applies to workers started after the check. Window and parent values still win.
The daemon does not signal or restart running workers. Their tool shells and Python kernels keep their existing values.

If the status check refuses the export, or the status command fails or times out, the daemon keeps its last good values, logs each refusal reason once, until the reason changes or a check passes the status step, and keeps checking.
If the export fails, times out, or would leave `DIRENV_REQUIRED` non-empty, the daemon discards the whole export, logs the reason, and stops watching.
Fix the problem, then run `prime-agent restart` to load the environment and resume watching.
If the start load fell back or left `DIRENV_REQUIRED` non-empty, the daemon does not watch. Restart after fixing the cause or allowing the required files.
Shutdown or loss of the socket lease also stops checks. The daemon cancels any direnv command in progress and ignores late output.

Checks log the same `Repository environment:` line with one of these results:

| Result | Meaning |
| --- | --- |
| `watch applied` | The export returned names. `changed` lists the names that now differ, and `ignored` the protected names. |
| `watch refused: <reason>` | The status check refused the export, failed or timed out. Checks continue. |
| `watch stopped: <reason>` | The export failed, timed out or would leave `DIRENV_REQUIRED` non-empty. Checks stop until a restart. |

A check with no change writes no line. A refusal that clears with no change also writes no line, so `watch refused: <reason>` can be the last line while checks run normally.

## Process Topology

```mermaid
flowchart TD
    clients["Interactive · print · JSON · RPC clients"]
    supervisor["Detached supervisor"]
    catalog["Catalog subprocess<br/>saved-session scans"]
    residentA["Resident worker<br/>root A · RLM descendants · kernels"]
    residentB["Resident worker<br/>root B · RLM descendants · kernels"]
    owned["Client-owned worker<br/>hidden root · RLM descendants · kernels"]

    clients <-->|"public local protocol"| supervisor
    supervisor --> catalog
    supervisor --> residentA
    supervisor --> residentB
    supervisor --> owned
```

The supervisor owns public sockets, client attachments, routing, global agent-message delivery, worker health, command journals, and coordinated updates. It does not execute providers, tools, compaction, bash, kernels, schedules, or transcript scans.

The catalog subprocess owns saved-session scans and inactive-session file operations. A catalog failure can fail a catalog request without interrupting active workers.

Each worker owns one root `AgentSessionRuntime`, its root `AgentSession`, scheduler, kernels, and every RLM descendant below that root. New, switch, fork, and import operations replace the root runtime inside the worker while preserving the public active-session ID.

## Host execution and isolation

Prime Agent does not register a built-in `bash` tool by default. The model runs shell commands with REPL `bash()` in the Python kernel. The kernel and its shell commands run as your OS user, with access to that user's files, network, and credentials. The same permissions apply in detached workers, subagent sessions, and turns started by scheduled prompts or heartbeats.

The daemon manages session ownership and worker lifetime. A resident worker can keep running after its client disconnects. The daemon and its worker processes are not a security boundary. Prime Agent has no built-in sandbox for the Python kernel or any of these shell execution paths.

The opt-in [sandbox extension example](../examples/extensions/sandbox/) adds a `bash` tool with filesystem and network restrictions on macOS and Linux. It also applies those restrictions to interactive `!` and `!!` commands through the `user_bash` event. The tool and interactive commands use the local shell without the example's restrictions if sandboxing is disabled (`--no-sandbox` or `"enabled": false`), the platform is unsupported, or initialization fails.

The example does not restrict RPC `bash` or REPL `bash()`. RPC `bash` runs in the local shell without emitting `user_bash`, both in-process and in daemon mode. REPL `bash()` starts the local shell directly from the Python kernel.

To restrict shell and kernel execution, run the client and its daemon inside an external sandbox. If a compatible daemon already listens on the selected socket outside the sandbox, the client reuses it. That daemon starts new workers outside the sandbox too. Stop the daemon on that socket first with `prime-agent shutdown --socket <path>` (a bare `prime-agent shutdown` stops every daemon and all their workers), or give the sandboxed client its own unused socket with `--daemon-socket <path>`. Attaching to an existing worker does not move it into the sandbox.

[Monty](monty.md) is a separate, opt-in tool for sandboxed Python scripts. It does not sandbox the kernel or the host tools it calls.

## Resident Workers

Normal interactive sessions use resident workers:

- The supervisor starts one detached process group per active root tree.
- Closing the TUI detaches the client; it does not stop the worker.
- Worker descriptors, authentication tokens, active-session IDs, session paths, and recovery journals are written with owner-only permissions under the agent directory.
- Workers monitor the public supervisor socket. If it disappears, one worker acquires an atomic launch lease and starts a replacement supervisor.
- A replacement supervisor adopts live workers and their active-session IDs.
- When you stop a root session and its process sends nothing for three heartbeat intervals (about 45 s), the daemon treats it as hung and stops it. The process ends roughly a minute after the stop request, if the daemon can verify its identity; otherwise it stays. A healthy process that is blocked that long, or whose frames do not arrive, is treated the same and can lose Python state not yet saved.
  This needs a session process started by a build with this behavior. `stop` waits as before for a hung process from an older build.
  The daemon keeps waiting if the process still sends heartbeats but its close never ends. Stopping a child session of a hung process also waits; stopping the root session of that process ends every session in it.
  A due subagent job does not reopen an archived main session, including after a normal stop. This does not cover a main session without a saved transcript or one whose archived mark Prime could not save or cannot read.
  After a hung stop of an interactive session, jobs of loaded subagents stay saved and can run after you reopen the session.
  A stop request can report "did not stop" even if the process ends seconds later.
- A worker crash affects one root tree. Recovery retries after 250 ms, 1 second, and 5 seconds; three failures mark that root failed.
- SIGTERM stops the supervisor and its workers without archiving sessions or cancelling their schedules. This includes saved client-owned sessions.
  After the next daemon start, heartbeats and scheduled jobs can resume when you open the session or when a due job wakes it. A due job can wake a session only if its file is directly in the sessions root. For sessions stored elsewhere, heartbeats and scheduled jobs wait until you open the session.
- SIGINT and SIGHUP stop only the supervisor. The replacement supervisor adopts the running workers.
  During a daemon restart or a SIGINT/SIGHUP shutdown, SIGTERM stops workers if it arrives before handoff. After handoff, the workers can still start a replacement supervisor.
- During shutdown, another SIGINT or SIGHUP exits immediately. Further SIGTERM signals do not interrupt cleanup.
- `prime-agent shutdown` stops all daemons and their workers and archives their sessions. `--force` skips confirmation and kills unresponsive daemons, worker process groups, and tracked children.
- `prime-agent shutdown --socket <path>` stops one reachable daemon and its workers and archives its sessions without prompting. `--daemon-socket` is an alias. The command waits for the socket to stop accepting connections. It never kills processes or deletes socket files, and rejects `--force`. For a stale socket in the default socket directory, use `prime-agent doctor --fix`. Elsewhere, remove the socket file by hand only after confirming no daemon listens on it. If the daemon accepts connections but does not send a hello or is still listening after the wait, retry the same targeted command or run `prime-agent doctor`. `--json` prints `{stopped, failed}`, including targeted shutdown failures.
- After a successful `prime-agent shutdown`, with or without `--socket`, a daemon process that was already starting for a stopped socket exits instead of serving. A daemon started afterwards is not affected. A `prime-agent shutdown` that reports some daemons as failed also counts. With `--socket`, the stopped daemon saves the shutdown time itself. It saves none if it is an older version, if an update restart was prepared but not finished, if it crashes, is stopped by a signal (SIGINT, SIGTERM or SIGHUP) or loses its socket lock, if an error ends its shutdown before it saves the time, or if the write fails (then it logs that). The command can still report success, and a daemon that was already waiting for the socket can then serve.

There is no fixed session, worker, client, or workload cap in this layer.

### How SIGTERM stops the workers

Workers run detached and watch the supervisor socket, so a supervisor that only exits is
restarted by its own workers. On SIGTERM the supervisor first marks each worker as stopped
on purpose, then stops it:

```text
kill -TERM <supervisor>
      |
      v
1  choose the workers' fate once: handoff | preserve | archive
      |    SIGTERM before handoff turns handoff into preserve
      v
2  for each worker: set its stop record in memory, then write it to the descriptor
      v
3  tell clients the daemon is shutting down
      v
4  stop each worker: ask it to shut down, force on timeout (known PIDs only);
   delete its descriptor once it has exited
      v
5  disconnect clients, release the socket, exit 143
```

A worker that loses its supervisor connection checks its own stop record before it acts:

```text
supervisor connection lost
      |
      v
matching stop record? (same PID, same token, stopped by SIGTERM)
   yes --> exit without starting a supervisor
   no  --> socket still accepts connections --> keep waiting
           socket gone --> take the launch lock --> check the record again
                                                --> start a replacement
```

| Signal or command      | Workers                          | Sessions             | Exit code |
| ---------------------- | -------------------------------- | -------------------- | --------- |
| SIGTERM                | stopped, with a stop record      | saved; reopen later  | 143       |
| SIGINT or SIGHUP       | handed to the next supervisor    | stay live            | 130 / 129 |
| `prime-agent shutdown` | stopped                          | archived             | 0         |

Before the socket is prepared, no worker is loaded yet and a signal ends the process at once.
If both writes of a stop record fail and the worker cannot be stopped either, that worker
can outlive the supervisor.

## Client-Owned Workers

Headless and ephemeral clients use the same worker runtime as interactive clients but give the worker a client-owned lifecycle:

- print, piped stdin, and JSON mode remain one-shot;
- RPC keeps LF-delimited JSONL framing and accepts prompts until EOF;
- interactive `--no-session` uses an in-memory session;
- normal completion explicitly removes the worker without archiving it;
- unexpected client loss starts a bounded cleanup grace period;
- reconnect with the same stable client identity cancels cleanup; and
- default lists, global schedules, and peer routing omit client-owned workers unless the owner explicitly addresses them.

The full launch environment remains in supervisor memory and is not written to the worker descriptor. Direct SDK calls to print and RPC modes remain in-process so embedders can pass non-serializable extension factories.

## Session Ownership and Leases

Every persisted session is protected by a process-safe lease keyed by canonical JSONL path.
The lease has two parts: a lock folder beside the transcript (`<session>.jsonl.lock`), which every
daemon that uses the session file sees, and a record under the daemon's agent directory.
If the session folder cannot be written, only the record in the agent directory is taken, unless
another live process already holds the lock beside the transcript.

- A worker acquires a target lease before opening a session.
- Runtime replacement acquires the new lease before releasing the old one.
- Concurrent opens return `session_already_active`. It names the owning active-session ID only when
  the owner uses the same agent directory.
- Concurrent creates for the same path converge on one worker launch.

This prevents daemon workers and one-shot clients from writing the same transcript concurrently.

A copied session file keeps the session ID of the original. Prime refuses to open or continue such a copy
while another file with the same ID is open in a live process that uses the same agent directory. With mesh
messaging, it also refuses a copy while the session's enrolled file still holds that session, even if that file
is closed. The same rule applies when a worker or an update restart reopens a session, when a finished subagent
is reopened, and to a direct `-p`, `--mode json` or `--mode rpc` run. Open the file that the error names, or use
`--fork <copy>` to start a new session from the copy. If the copied transcript was rotated, `--fork` also needs its
archive files. Without them it fails and changes nothing.

If the first line of the enrolled file is damaged or unreadable, the error says that the file cannot be verified.
If the file has contents and Prime cannot recover the header, Prime refuses to open it and leaves it unchanged.
An empty file, or one that holds only zeros or blanks, becomes a new session.
Repair its first line, or use `--fork <copy>`.

- A switch to another file inside a running session is not checked.
- With native messaging, nothing records which closed file is the original, so either one can open.
- If a daemon opens both files at the same moment with one agent directory, at most one opens, and both can be
  refused. Open the one you want again. Two direct runs that start at the same moment can still open both.
- A copy whose first line is damaged cannot be recognized.
- A hard link to the enrolled file counts as another file.
- If an import or switch ends but its mesh endpoint is not confirmed, the enrollment can still name the old
  file. Opening the new file is then refused while the old one exists.
- If a move stops after it published the new files, a moved subagent can be refused while its old file and
  enrollment remain. The next start of the daemon that the session moved from tries to finish the move. The
  refusal can last longer, for example while an old file is open, another daemon holds the enrollment, mesh
  messaging is off there, or the move record fails its checks.

A mesh message to a closed session starts no worker while a copy of its file is open. The message stays
unacknowledged, so the broker sends it again. Exception: a leftover registration of a dead worker can still cause
one start, which is then refused.

Native agent-message wakes also refuse a saved copy when a lease snapshot finds the same session ID live at another canonical path.

## Mesh Agent Messaging

Set `"agentMessageTransport": "cotal"` in global settings for durable agent messages
across daemons on this computer. Project settings cannot enable it. Activation needs
operator approval; after approval, run `prime-agent restart` after changing it.
The default, `"native"`, keeps existing family messaging unchanged.

On macOS, `prime-agent mesh install` creates `<agent dir>/mesh`, starts a launchd agent,
waits for the broker, and creates the private signer. It requires Cotal CLI 0.202.6 on
`PATH`. Install, stop, status, doctor, due rotation and deletion of enrolled sessions
refuse any other version, malformed output or version-read failure before using
incompatible Cotal commands. The CLI header
decides compatibility, not adapter versions. An external upgrade is not prevented.
The service runs `cotal up --space prime --server <URL> --no-manager --foreground` in the mesh home,
with `COTAL_HOME=<mesh home>/home`. Options are `--mesh-home`, `--server nats://127.0.0.1:<port>`
and `--label ai.prime.mesh.<name>`. `--mesh-home` is test-only. Foreground mode lets
launchd own the broker and delivery process; Cotal 0.202.6 otherwise detaches.

To upgrade an existing 0.79.0 mesh, use a coordinated outage:

1. Pause sends. Stop all Prime clients, daemons and workers, external bridges
   (including cotal-agy), issuers and resolvers. Detaching clients alone leaves workers
   running; use `prime-agent shutdown` for each relevant daemon and confirm they stopped.
   While the broker still serves, read the `state.messages`
   count for each JetStream stream `KV_cotal_issued_prime` and `KV_cotal_accepted_prime`.
   Use `nats --server <URL> --creds <scoped-provisioner-creds> stream info <stream> --json`
   with an authorized scoped credential. If either count is nonzero or unavailable,
   stop for an operator decision: recreation invalidates existing issued generations
   even though it backs them up.
2. Unload the rotation, renewal and mesh jobs, in that order. Confirm every broker
   and delivery process is stopped. Make a private cold backup of the complete mesh
   home, its Cotal data and all plists.
3. With jobs still stopped, install Cotal CLI 0.202.6, then the matching Prime build.
   Do not run mesh commands against mixed versions. From the mesh home, set
   `COTAL_HOME=<mesh home>/home` and `COTAL_SKIP_CONNECTOR_SEED=1` for both manual
   Cotal commands below. Start Cotal once with
   `cotal up --space prime --server <URL> --no-manager --recreate-issued-stores <new-private-backup-dir>`.
   The legacy stock File membership store is converted to Memory. Verify broker
   and delivery readiness and the retained durable counts before stopping that
   one-shot start with `cotal down --yes`.
4. Run `prime-agent mesh uninstall` and then `prime-agent mesh install` with the
   original label and server. This replaces the old plists with foreground ones
   without deleting enrollment data or the existing signer. Do not simply start
   the old plists after upgrading; they no longer keep Cotal in the foreground.
5. Check `prime-agent mesh doctor`, native durable counts and delivery health.
   Restart the matching Prime daemons and upgraded external bridge before resuming
   sends; confirm a message can be delivered and acknowledged. If a check fails,
   keep writers stopped. Restore the complete cold backup with both old versions
   to roll back; downgrading only the executables does not reverse the store migration.

Cotal renews its 24-hour daemon credentials only from its manager, which `--no-manager`
omits. Install therefore adds a second launchd agent, `<label>.renew`, that runs
`cotal doctor auth --fix` in the mesh home at load and every 10 minutes. Cotal's repair
re-signs only credentials past their renewal point, at 75% of their lifetime. It logs to
`<mesh home>/renewal.log`, about 125 KB a day.
The two $SYS credentials, `membership-observer.creds` and `connection-evictor.creds`,
have a 30-day lifetime. The renewal agent cannot re-sign them. Install adds a third
agent, `<label>.rotate`, that runs `prime-agent mesh rotate --if-due` daily at 04:00
local time. It rotates when either credential reaches 75% of its lifetime, about
every three weeks. Its command output goes to `<mesh home>/rotation.log`; broker
boot output stays in `service.log`. The job uses the managed native installation's
upgrade-stable launcher when available, else the launcher named by
`PRIME_AGENT_LAUNCHER_PATH`, which `prime-agent.sh` sets for a source checkout.
`prime-agent.sh` exports that variable to every child shell, so a declared
`prime-agent.sh` must be the checkout nearest the running CLI: install refuses
another checkout's script, such as the main checkout's from a worktree, before
writing mesh files. Other declared wrappers are used as given.
Otherwise, install requires the absolute `prime-agent` entry on `PATH` to resolve
to the running CLI. It keeps that entry, not its resolved symlink target, so an
upgrade can replace the target. A shadowing installation on `PATH` is refused
before mesh files are written. For another wrapper, such as a package-manager
shim, set `PRIME_AGENT_LAUNCHER_PATH` to its absolute path before installing.

Install refuses an occupied service, renewal or rotation label, or broker port.
Labels ending in `.renew` or `.rotate` are reserved. If startup, signer creation or
loading either scheduled agent fails, install attempts to remove all three agents
and plists but keeps the home. Rotation-job failures appear in `rotation.log` and
renewal failures in `renewal.log`. Status
and doctor report the rotation job's last exit code and fail once either $SYS
credential is more than 26 hours past its 75% renewal point, even if the job remains
scheduled. The error names `rotation.log` and `rotation.lock` for investigation.

- `prime-agent mesh start` and `stop` start or stop the installed service. Start
  refuses a legacy plist without `--foreground`; reinstall the mesh first. Stop runs
  `cotal down --yes` in the installed mesh home so foreground Cotal exits cleanly
  and launchd does not restart it. Stop requires Cotal CLI 0.202.6.
- `prime-agent mesh status` first checks every RLM ledger locally, even without the
  mesh home, broker or Cotal CLI. If the mesh home or its `.cotal` directory is missing,
  it stops after that check. Status then requires the exact CLI version before
  launchd or Cotal health probes. Full output includes the CLI version, service
  state, renewal-agent and rotation-agent states, the rotation job's
  last exit code, $SYS last-rotation and expiry times, store bytes, service-log and
  renewal-log bytes, enrolled-session count, and each
  session's stored, unacknowledged message count. A session that unenrolls during the
  check is listed as left and does not fail status. A missing renewal or rotation
  agent fails status; reinstall the mesh to add it. A leftover temporary rotation
  plist also fails status. An unreadable $SYS credential is reported by filename;
  status finishes broker, store and session diagnostics before failing. When the service
  is running, status also requires a `delivery.*.pid` record under `<mesh home>/.cotal`
  that names a live process. Missing, dead or unreadable delivery records fail after
  those diagnostics and name `launchctl kickstart -k gui/$UID/<label>` for recovery.
  This delivery check does not run for a service stopped with `mesh stop`. On macOS,
  a serving broker without a running launchd job also fails status and doctor.
- `prime-agent mesh doctor` checks the exact CLI version first, then ledger and status
  health, then Cotal auth. A failed version check still stops before ledger diagnosis;
  use `mesh status` for that offline check. An unhealthy check sets exit code 1.
- `prime-agent mesh rotate` rotates the $SYS credentials now. With `--if-due`, it
  changes nothing when neither credential is due and prints the next due time.
  Missing or malformed credential lifetimes fail before the service stops.
- `prime-agent mesh uninstall` removes all three agents and plists, including any
  temporary rotation plist, not the mesh home, signer, enrollment records or stored
  messages. It also works with older installs that lack the scheduled agents.
- Install, uninstall, start, stop and rotate refuse platforms other than macOS
  without changes.

Rotation normally causes an outage of up to about a minute. The configured waits
and tool timeouts allow up to 297 seconds (about 5 minutes) including failure
and recovery. This excludes filesystem delays and process-scheduling overhead.
Sessions reconnect afterward. If the service was stopped with `mesh stop`, rotation
still renews the credentials, then runs `cotal down --yes` for the restored service
so it stays stopped, including after a failed rotation. Rotation refuses, before stopping
anything, a service in any other launchd state, such as a pending respawn.
It stops the renewal and service jobs, then waits for the broker port and recorded
Cotal processes to stop. A temporary foreground launchd job boots the same service
with `--rotate-sys` and no `KeepAlive`. After both $SYS issue times advance and their
30-day lifetimes are verified, rotation stops that job, removes the temporary plist
once launchd confirms the job is gone, waits for its processes to exit, and restores
the installed service and renewal jobs. The installed service plist never changes.
Rotation unloads jobs with launchd bootout and waits for Cotal processes to exit.
Unlike Cotal 0.79.0, Cotal 0.202.6 also stops delivery during `down`.
If the daemon outlives the rotation stop wait, rotation still restores both jobs and exits nonzero with
"temporary rotation job removed, processes still stopping". When every earlier
step succeeded, the credentials are already renewed. The temporary plist is gone,
so a later rotation can run once the process exits. The restored service reuses that
process, and Cotal does not restart delivery after it exits. Status and doctor detect
the missing delivery process even when the broker still serves. When a live delivery
PID record causes the cleanup timeout and the service was running, the error names
the restart command: after the process exits, run
`launchctl kickstart -k gui/$UID/<label>`. A port-only timeout, a live broker PID
without live delivery, an unreadable PID record or a retained temporary plist
does not add this hint.
Each stop wait has a 30-second deadline; its final port probe can take one second
more. No failed step is hidden; recovery still attempts to restore both installed
jobs, even when a job lookup fails or is killed.
SIGINT, SIGTERM and SIGHUP are deferred while jobs are stopped; recovery finishes
before rotation exits nonzero naming the signal. The 297-second bound includes
three bootouts (5-second calls plus 30-second removal waits), two process/port
stop waits (up to 31 seconds each, including the final 1-second port probe), two
30-second readiness waits, eight other 5-second calls (version, preflight
lookups, temporary bootstrap, restore lookups and bootstraps), and a final
30-second `cotal down` when restoring a previously stopped service.
The scheduled agent sets `ExitTimeOut` to 330 seconds, leaving 33 seconds of margin.

Rotation holds `<mesh home>/rotation.lock` exclusively and records its owner PID.
A concurrent rotation refuses to run while that PID is live. A later rotation takes
over a dead owner's lock and reports it. Unreadable owner content refuses rotation;
confirm no rotation process is running before removing that lock. If
`rotation-boot.plist` remains, status reports that recovery is needed. After
confirming no rotation is running, uninstall and reinstall the mesh. If the jobs
are unloaded but no temporary plist remains, restore the service first with
`launchctl bootstrap gui/$UID ~/Library/LaunchAgents/<label>.plist`, then restore
the renewal job with `launchctl bootstrap gui/$UID ~/Library/LaunchAgents/<label>.renew.plist`.

**Warning:** Rotation makes earlier full Cotal backups unrestorable against the new
trust chain. Take a fresh full backup after rotation. The data account, agent
credentials and JetStream store are unchanged.

`cotal status --components` also probes other entries in the mesh home's private Cotal
registry, which install creates with only Prime's broker.

A session with a session file enrolls on create or open. The supervisor takes its claim,
reuses or creates a private enrollment record, provisions the inbox, writes a directory
entry, and starts an endpoint. The identity stays the same across restarts. Children
enroll only after they have a session file. Fileless sessions cannot send or receive.
All daemons must use the same agent directory.

Any process running as the same OS user that can read the mesh files can act as the
mesh signer. The mesh is not a security boundary between those processes.

A claim permits one supervisor to pull a session's inbox. A live claim held elsewhere
prevents a second endpoint. The holder delivers to idle or saved sessions and wakes a
worker when needed. Opening elsewhere does not transfer a live claim. A session opened
in a daemon that does not hold its claim cannot send agent messages, including to its
family. Closing a worker or its session does not release the session's mesh claim.
Open the session in the daemon that holds its claim.
Stopping that daemon releases its claims. The daemon that has the session open then takes
the claim on the session's next agent message send, or on its next roster change, at most
once every 30 seconds. Until then, messages sent to an idle session wait in its inbox. Workers from
before mesh support must be restarted; restarting only the supervisor can leave them
running. Mesh sends and handoffs refuse old workers with a restart message.
`prime-agent send` and RPC `send_message` still refuse non-session clients in Cotal mode.
Use `prime-agent notify` for a model-free, one-way notification from `gate-watcher`:

```sh
prime-agent notify --daemon-socket /path/to/daemon.sock --json reviewer -- "Gate check finished. No reply expected."
```

`notify` accepts one session ID or unambiguous name. Options must precede `--`;
all text after it is message content, including flags. It has no `--from` option.
The daemon must already be running with Cotal enabled and advertise `mesh_notify`
(protocol 7, schema 37). The command never starts a daemon or falls back to native delivery.
Socket selection is explicit `--daemon-socket`, then the repository daemon for the
current folder, then the default daemon. **Launchd callers must pass `--daemon-socket`**
to select one sender host without relying on the working folder or temporary directory.
All participating daemons must share the same agent directory and mesh.

The sender host lazily creates a private `senders/gate-watcher.json` record under the
mesh home. It reuses that NKey and lifecycle after restart and holds an exclusive
process lease while hosting the endpoint. A second live host refuses before publishing.
There is no sender session, transcript, worker or directory entry. The recipient can
still wake a worker and run a model turn. A stored receipt does not prove that it did.

**Any process of the same OS user can send as `gate-watcher`.** The daemon socket is
private to that user, but the daemon cannot tell one of the user's processes from
another, so it does not refuse a session or script that runs `prime-agent notify`.
No agent tool sends `mesh_notify`, but a session's shell can run `prime-agent notify`.
Give the command only to the job that should send as `gate-watcher`.

**`gate-watcher` is not a reply address.** Name-based replies fail if no real session
has that name. A real session named `gate-watcher` receives replies addressed to that
name. Direct Cotal replies to the notification principal are acknowledged and logged
as unsupported-reply drops, without waking a worker or sending a response.

With `--json`, stdout contains exactly one object:

- Exit 0: `{ "outcome": "stored", "receipt": { ... } }`. The normal stored receipt
  includes its broker `sequence` and `cotalId`.
- Exit 1: `{ "outcome": "failed", "error": "..." }`. Nothing was published.
- Exit 2: `{ "outcome": "unknown", "error": "..." }`. Storage is not confirmed;
  this includes publish rejection, a lost acknowledgement or daemon response, and a
  malformed result after submission. **Do not automatically resend an unknown outcome.**
  A resend can duplicate the message. The watcher must track its own events.

Without `--json`, the command prints one short result line. It sends one request with
no reconnect recovery. Sender setup, reconnect and publish share a 30-second operation
budget; the CLI allows 35 seconds for the daemon response.

Switching to the current enrolled file also takes the replacement barrier: the
endpoint closes before the open, and held messages return without an early acknowledgement.
A foreign claim refuses before file or runtime changes with `claimed by another daemon`.
The revision-35 begin fields `sessionFile` and `overwrite` remain accepted but unused.
Same-ID import and switch refuse when another holder is live, the supervisor offers
no replacement barrier (restart the daemon), or the worker predates the barrier
(restart that session). After a post-copy failure, stop the failed session and reopen
its file from disk before mesh delivery resumes. The barrier clears queued mesh
messages. They return after the broker's acknowledgement wait, even when the
replacement is cancelled.

`<mesh home>/directory/` carries IDs, names, principals and home sockets, never secrets.
An exact ID wins; otherwise a case-insensitive name must match exactly one entry.
Unknown targets, ambiguous names and another space have distinct errors. Renames update
the entry under a per-session lock. Deletion removes the entry before the enrollment
record under that lock, so stale publication cannot restore the entry.

Deleting a session closes its endpoint before removing its lifecycle's inbox while
holding its claim. If another live supervisor holds the claim, deletion leaves the inbox
and logs the session ID.

The holder removes the inbox when it next finds the entry gone, before a handoff or at an
endpoint start. An idle holder keeps the inbox until one of those checks runs. A partial
removal is logged and not retried; consumers left still count toward the limit.
A failed endpoint close keeps the claim and prevents a second endpoint.
Whole-mesh shutdown releases claims before exit. Queued deliveries and late persistence
frames settle nothing after close.

When the mesh is on, deleting a session discards stored, unacknowledged messages, and
restoring it from Trash does not restore them. Deleting while the transport is native
leaves that session's directory entry, enrollment record and inbox unchanged. A stale
entry can still accept stored messages, but startup skips a missing file and those
messages wait. If an active endpoint finds its file missing, each handoff refuses
before waking a worker or recreating the file, leaves the message unacknowledged,
and logs the session and missing-file reason. No automatic repair is added.

Deliberately deleting an RLM child retains its transcript but removes its mesh entry,
record and, when its claim is available, lifecycle inbox. Only a committed ledger
delete for that exact canonical child path authorizes this exception to file absence.
An ordinary roster removal, a session swap or an unbound queued child is not proof.
The retained transcript cannot re-enroll even on explicit reopen, so that session
cannot send or receive agent messages in Cotal mode. There is no clear-on-open rule.

A closed parent can move with retained child transcripts after all live RLM ledger
edges are deleted. Completion alone does not delete an edge. The move names blocking
child IDs and retains the lease and scheduled-job refusals across the whole tree.
Before publishing any moved child path, it durably copies that path's deletion proof
to the target session folder's ledger. Source tombstones remain in place. Deleted
children stay deleted after a move, including explicit reopen and daemon restart.
Transcripts without ledger edges move only as history; no edge or enrollment is
created for them. Existing non-deleted child enrollments transfer under their claims,
without changing identity or inbox. The parent's existing mesh identity and inbox
follow its move.
See [Moving a Closed Session](sessions.md#moving-a-closed-session) for preview,
space requirements, archive redirects and interruption recovery.

Saved-session deletion in either transport acquires the canonical session-file lease
before any removal or child tombstone. It also reserves saved child transcripts and
other session files under that session's artifact directory. A live lease anywhere in
that set refuses the whole delete and names the held path, without changing files,
artifacts, child tombstones or mesh state. Close that session there first, then retry.
An unreadable or corrupt lease owner also refuses deletion. File symlinks share their
target's lease; symlinked directories are not traversed. Same-ID copies at different
canonical paths stay independent. Other artifact files without a lease or a first-line
session header are skipped, without creating lease records.
The artifact scan is a point-in-time snapshot. Files created after the scan are not reserved.
A `.jsonl` transcript also has a lock beside it, so deletes see leases of daemons with a
different agent directory too. They still miss such leases for files without the `.jsonl`
name (links are followed first), for child transcripts that are missing, empty or damaged, and in
folders where the other daemon could not write its lock.

After a successful forwarded delete, the worker releases its lease before the
supervisor's unchanged mesh cleanup. That cleanup still checks the exact file's absence.

Direct SDK runtimes participate only when session leases are enabled. Other writers can
still recreate a deleted transcript. With the mesh on, it can re-enroll after restart
with a new identity and lifecycle, but the old inbox's messages are lost.
The directory lock alone does not prevent that recreation.

There is no per-daemon endpoint cap. NATS's default is 1000 consumers per stream, so the
space supports about 1000 enrolled inboxes. Each uses one consumer in `DM_prime` and one
in `DLV_prime`. Presence and channel watches are off. Status prints
`DM_prime: <count> consumers / 1000` and the equivalent `DLV_prime` line. Counts can differ
after partial removal. Orphan consumers count even without an enrollment record.
These lines count durable consumer directories on disk. Cotal's pending-count inspection
can leave temporary memory-only DM consumers. They also use the limit but are not in
these disk counts. The client sets a five-minute inactivity threshold and attempts
immediate cleanup.
The broker store has no retention limit. `service.log` and `renewal.log` are not rotated.
Monitor the reported sizes; a full disk can make sends fail. Status queries pending counts
once per enrollment and gets slower as the number of sessions grows.

Deletion lookups run under the directory lock. Cache hits skip replay but still stat,
open and close every ledger. An append invalidates the cache; replaying all ledgers
lengthens the hold. Under load the lock can give up after about one second, leaving
entry, record and inbox state behind. The failure is logged and is not retried.

Any unreadable, malformed or over-bound committed `*.jsonl` ledger under
`<agent dir>/rlm-ledger/` blocks new mesh enrollment, directory publication and deletion
reconciliation for every session in that agent directory, including top-level sessions.
Existing endpoints need not stop, but restarted sessions can be unavailable. The log
names the file and cause. Failed reconciliation authorizes no removal of existing mesh state.

`mesh status` and `mesh doctor` report every independently failing ledger, with its
path, cause and parse line or read limit. `CHECKED` is a point-in-time read, not a
promise that a later append stays healthy. The check uses the same committed-line
parser and bounds as enrollment. An unterminated final line remains uncommitted and
is ignored unless the file already exceeds the byte limit. Diagnosis changes no
ledger, directory entry, enrollment record or inbox.

**Warning:** Moving a ledger out of that directory removes its topology and deletion
proof. Its deliberately deleted children can then re-enroll. Do not move it without
accepting that loss of protection.

To recover:

1. Stop all writers for that agent directory, including workers that can outlive a
   supervisor restart.
2. Back up each exact reported file before changing it. Do not hand-edit committed records.
3. Choose the recovery that matches the failure:
   - For an uncommitted, unterminated tail, remove only that tail.
   - For a bad interior or other committed record, or a record or byte limit failure,
     an older backup can omit later deletion records. Deliberately deleted children
     can then re-enroll. Check that loss of protection before restoring a usable
     trusted backup. If no usable backup exists, move the file outside the ledger
     directory only after accepting the loss described in the warning above.
   - For a read or access failure, correct file access as needed.
4. Restart the writers and retry the session open.

Prime does not repair, truncate, move or restore ledgers during diagnosis.

A successful send returns `deliveryStatus: "stored"`, a stream sequence and a Cotal ID.
This means the broker stored the message, not that the target wrote it. A delivery is
acknowledged only after its own entry is written, or after an explicit cleared/closed drop.
Crashes and other drops leave it unacknowledged for redelivery. A delivery above the first
marks its text as possibly repeated. Already-held IDs are not added again.

If a message's turn ends but the message cannot be saved, later messages go on. The delivery
stays open and is acknowledged only when the message is saved after all, or when the session is
killed, completed or replaced. An unload, a shutdown or a crash leaves it unacknowledged: it comes
back, can wake the session and can run its turn again, tool calls included. A later message may
have run before it by then.

The broker can lose recently stored messages on a power loss or OS crash before
it syncs them to disk.

- `Message was not stored: ...` names a failure before publish: mesh unavailable,
  missing enrollment or directory, unknown/ambiguous target, or a reconnect deadline.
  Reconnect waits share the send's total 30-second budget. There is no native fallback.
- `Message storage outcome is unknown: ...; a resend can show the message twice`
  means publish failed or its acknowledgement did not arrive within that budget.
  The broker might have stored it. Prime does not retry; check the target before resending.
- Enrollment, wake and inbox-removal errors log the session ID and a redacted reason.
  Missing or invalid signers refuse enrollment and sends without printing their contents.

To roll back after activation, set `"agentMessageTransport": "native"` and run
`prime-agent restart`. Stored, undelivered messages stay on the broker until mesh mode
is enabled again.
They are neither lost nor sent natively. `prime-agent mesh status` reports how many remain.

## Scheduling

Scheduled turns use the session's [host execution permissions](#host-execution-and-isolation).

Each worker runs one scheduler for its root and descendants. Jobs are persisted per session in `session-artifacts/<session-id>/scheduled-jobs.json`; workers do not share a global cron file.

Due ticks are claimed and advanced before prompt delivery. A crash therefore does not replay an uncertain prompt. Different target sessions dispatch independently, and a still-active claim coalesces later missed ticks instead of building an unbounded backlog.

Resident workers keep scheduling across supervisor replacement. Worker recovery marks uncertain claims interrupted, keeps the advanced schedule, and resumes future ticks only. The supervisor routes schedule commands and merges worker summaries for global listing.

The global `heartbeats_list` keeps returning rows when a starting, recovering, or ready
resident worker cannot answer.
If the worker has a snapshot, the daemon can report its last rows, which may be out of date.
Rows from answering workers and the passive catalog take precedence over stale rows for the same job.
After a refresh failure, the daemon returns cached rows for a ready worker while it retries
in the background. If the ready worker has no snapshot, or reports a new change, the list waits
for the bounded refresh.
The Agents View warns about any unavailable worker. The `/heartbeats` manager warns only about
its own session worker, which also hosts its subagents.

The global `heartbeats_list` response change is backward-compatible. Schema revision 49 adds the
optional `unavailableWorkers` field. Clients use it only with the `heartbeat_catalog_partial`
capability. Older clients still receive success and can read the rows, but cannot tell when rows
are missing or out of date. The RPC `list_heartbeats` response also has this optional field.

Each `unavailableWorkers` entry contains the worker’s root `activeSessionId`, `error`, and
`servedStale` (`true` when cached rows were included for that worker). Replies with no unavailable
workers omit the field. The global list excludes workers already marked failed.
A session-scoped `heartbeats_list` with `activeSessionId` still reports an error when that
worker cannot answer.

## Automatic Runtime Reload

Set `"autoReload": "idle"` in global `settings.json` to reload runtime files automatically.
The default is `"off"`. Project settings cannot enable it. This applies to every
session in a daemon worker, including its child agents, but not in-process SDK sessions.

Each worker checks every 15 seconds. It compares the loader's input snapshot with
current file paths, sizes and modification times. A change must stay the same across
two enabled checks before an idle session enters the queue. Reloads run one at a time
per worker. Busy sessions wait until their own work and running children end.
Queued actions, next-turn messages and accepted prompts also defer reload. Kernel
restore notices are the exception: they do not defer reload. A new restore replaces
any queued restore notices, but still reports names that earlier restores lost
unless the current restore recovered them.
The session checks again after holding input, so work or a runtime replacement that
arrives while it waits prevents the reload.

Inputs include default and configured resource roots, local package directories and
manifests, context files, `SYSTEM.md`, `APPEND_SYSTEM.md`, explicit prompt files, and
resources added by extensions. The reload-relevant settings are `packages`,
`extensions`, `skills`, `prompts`, `themes`, `enableSkillCommands`, `enableBuiltinSkills`,
`bundledSkills`, `monty`, `codemode`, `codemodeOpenAPI`, `codemodeExcludeTools`, `mcpServers`,
`mcpCatalogSources`, `shellPath`, `shellCommandPrefix` and `decisionApi`.
Reload keeps the current active tool names. A changed `monty` default applies to new sessions without an explicit tool list.
Other settings do not trigger reload. Neither do `auth.json`, `models.json`,
`keybindings.json`, transitive extension imports or npm package internals.
Dot entries, `node_modules`, `.git`, `__pycache__` and `.venv` below watched roots are excluded.
Unreadable inputs, inventories above 20,000 entries or trees deeper than 12 disable
automatic reload for that session. Edits that preserve size and modification time
can be missed. Two-check settling reduces, but cannot prevent, loading a partial update.

**Every automatic reload restarts the Python kernel.** Values that cannot be saved,
values above 16 MiB each, or values above the 256 MiB total limit can be lost.
A visible transcript entry names the changed areas and kernel restart. Extensions
receive `session_start` with `reason: "reload"` and `trigger: "auto"`. Restore
notices name lost values. A failed reload can leave a partly rebuilt runtime;
it adds a failure entry and is not retried until its inputs change.

Turning the setting off takes effect at the next check. It drops reloads that have
not started and clears pending comparisons. Turning it back on needs two checks.
Graceful worker shutdown waits without a time limit for a started reload, with a
warning every 30 seconds. Update restart keeps its existing preparation limit.
If that limit ends during a reload, the update fails with an error naming that
reload, rolls back, and can be retried. The reload keeps running. A hung extension
can therefore block graceful worker shutdown and make updates fail until it ends.
The supervisor can finish shutdown while marking the worker for recovery.
Use `prime-agent restart --force` or send SIGKILL to the worker if a reload cannot finish.
Repeated edits can cause repeated reloads; turn `autoReload` off to stop that churn.

## Public Daemon Protocol v4

The public local socket is JSONL-framed. The current protocol provides:

- versioned command envelopes with stable client and command IDs;
- capability negotiation and per-command compatibility metadata;
- generation-aware event cursors `{ generation, sequence }`;
- reconnect with a stable identity and resume cursor;
- attach acknowledgment plus coherent snapshots;
- begin/chunk/end snapshot streaming with a 512 KiB target chunk size;
- file-backed transcript caches above 4 MiB;
- resident and client-owned worker lifecycle commands;
- daemon-side headless completion, session-header, bash, and retry operations; and
- structured errors for recoverable cases such as an already-active session or uncertain mutation result.

Protocol version and schema revision are independent. A compatible addition can be capability-gated or require a schema revision; an incompatible wire change requires a protocol bump.

Protocol v1 is retained only for the one-release update handoff that prepares and stops an older daemon. A busy older daemon that cannot produce a recovery manifest is left running.

JSON and RPC client modes do not expose daemon greetings, envelopes, snapshot records, lifecycle events, or connection metadata.

## Questionnaire UI

Schema revision 33 adds the optional `questionnaire_ui` capability. This is a
capability-gated addition to protocol version 7, not an RPC wire change.
Only the interactive TUI opts its daemon connection into this capability.
The supervisor passes it to a worker only when every attached UI client
advertises it and the worker supports it. Standard dialogs remain available
when any client or daemon lacks the capability.

A native form uses one `extension_ui_request` with `method: "questionnaire"`.
Its `payload` contains parsed `questions` and saved `answers` keyed by question
ID. Each answer contains `value` and `wasCustom`.
The `extension_ui_response` carries `status` (`submitted`, `deferred`, or
`cancelled`) and answers in the same keyed format. Structured replies require
schema revision 33 and the negotiated capability. Standard dialog replies
remain unchanged.

The worker checks replies against the requested form. Unknown questions,
unoffered values, forbidden typed answers, and incomplete Submit replies end
cancelled with an error note. They never submit answers. A client-set change,
disconnect, or abort cancels a pending native request. The tool falls back to
standard dialogs unless the call was aborted.

Schema revision 40 adds the separate `deferred_questionnaires` capability on
protocol version 7. A capable client uses `list_deferred_questionnaires` to read
open forms on the current branch and `resolve_deferred_questionnaire` to mark a
form answered or dismissed. The daemon sends `deferred_questionnaires_changed`
only to clients that opt in. Older clients keep their existing dialogs and do
not receive the event. A new TUI connected to an older daemon hides the Questions
tray group and does not send the new commands. Revision 42 removes optional
message text and truncation metadata from the list response. It keeps
`context.askedAt` for the form age, so older tray clients still work.

See [Questionnaire](questionnaire.md) for tool parameters, controls, saved
progress, and extension cutover.

## Reconnect, Replay, and Snapshots

Every sequenced event belongs to a worker generation. Clients retain the last `{ generation, sequence }` cursor and present it on attach. The server reports whether the requested interval is complete, partial, or unavailable.

A generation change invalidates comparison with the old sequence. Missing replay is not fatal: the attach snapshot is the durable recovery baseline. `DaemonAgentConnection` applies the snapshot, ignores duplicate or retired-generation events, and reports a resynchronized session to the UI.

Large snapshots are encoded in the worker and streamed as opaque chunks through a bounded supervisor cache. The supervisor never constructs a history-sized object.

## Private Worker Transport

Supervisor-worker traffic uses a binary frame:

```text
4-byte JSON header length
4-byte payload length
small JSON routing header
opaque payload bytes
```

Workers serialize a public event once. The supervisor reads only the routing header and forwards the same payload buffer to eligible clients.

Assistant streaming uses compact start/delta/end payloads privately. The supervisor reconstructs the existing public `message_update` once per delta, so the full growing assistant message is not repeatedly transferred from worker to supervisor.

Private worker connections authenticate with per-worker tokens and are fenced to the current supervisor generation. This prevents an obsolete replacement supervisor from continuing to command an adopted worker. It is process coordination, not a sandbox boundary: all processes still run as the same OS user.

## Backpressure

Backpressure is attachment-local:

- a client with more than 8 MiB queued on its socket stops receiving incremental events until the socket drains;
- other clients and workers continue;
- the supervisor retains no unbounded per-client queue; and
- after drain, the attachment catches up from its cursor or receives a fresh snapshot.

Final transcript caching is separate from live partial-message reconstruction.

## Idempotency and Crash Recovery

Mutating commands are keyed by `clientId + commandId` and recorded before dispatch in an append-only journal.

- Repeating a completed command returns the stored result.
- A received command without a durable result is reported as uncertain and is not replayed.
- Reconnect retains the same command ID.
- Clients acknowledge completed mutations so journal entries can be compacted.

Workers journal operation transitions and detached subprocess identities. After a worker crash, recovery reaps its old process group and tracked detached bash trees, appends a visible recovery marker to the transcript, restores the root under the same active-session ID, and does not replay uncertain side effects.

## Coordinated Updates

Update preparation is two-phase:

1. Resident workers create non-destructive checkpoints in parallel.
2. The supervisor validates and atomically persists the aggregate manifest.
3. Only after every prepare succeeds does it commit and stop workers.

If preparation or manifest validation fails, prepared workers are released and all roots continue running.

## prime-agent restart

Run `prime-agent restart --check` to see what a restart might interrupt without
restarting a daemon or opening a session. Use the same daemon names or
`--daemon-socket <path>` as for `restart`. With no selector, the check probes all
reachable daemons and lists other discovered daemons as unknown.
Add `--json` for one report per daemon. Each report shows the sample time,
work in progress, child status, and pending dialog methods without dialog text.
It also shows overdue jobs and active cron jobs or heartbeats due within 15
minutes. Change that window with `--horizon <minutes>`. Paused jobs do not count.
A scheduled job that a running worker has started counts as work until its result is
saved. A session appears twice when a second worker still reports a job of it; the
summary line then counts it twice. A session that is still starting makes the coverage unknown, also when it is
client-owned.
Unavailable worker or schedule data is unknown, not idle. Client-owned sessions
are not inspected. A check can become stale as soon as work changes.

The check exits 0 when it runs, even if it reports reasons to wait or unknown
coverage. It exits nonzero if a selected daemon cannot run the check, including
older daemons that do not support it. It also exits nonzero when no daemon is
reachable. It does not write a restart log or status file.

`prime-agent restart` checks readiness before it restarts the selected daemons
one at a time. In a terminal, it asks you to confirm if it finds work in progress,
a job due soon, or unknown coverage. It also asks if the daemon does not support
the check or cannot recheck during preparation. Without a terminal, use `--force`,
even when every daemon is ready. With `--json`, use `--force` if confirmation is
required. `--force` skips readiness checks and confirmation.

On supported daemons, restart stops before closing sessions if preparation finds
a blocker you did not confirm. The check does not catch blockers that appear after
a worker's last check during preparation and before its sessions close. A cancelled
attempt can disconnect direct peers; they reconnect. These checks do not change
`prime-agent update`.
Before each daemon, it prints the run ID, the daemon name, its socket, its root (or `(none)`) and the planned status file under `<agentDir>/update-restarts/`.
With `--json`, these lines go to stderr, and stdout lists only the daemons the run attempted.

Each run appends JSON lines to `<agentDir>/logs/restart.jsonl`. Every line has `time`, `run` and `event`:

| Event | Added fields |
| --- | --- |
| `run-start` | `cwd`, `binary`, `version` |
| `target-start` | `daemon`, `socket`, `root` (or `null`), `statusFile` |
| `target-result` | `daemon`, `phase`, `total`, `restored`, `resumed`, `failed`, `code` |
| `run-end` | `outcome` |

`statusFile` is the planned path. It does not prove that the file exists.
The `code` of a `target-result` is one of:

- `ok`: the restart completed and no session failed.
- `skipped`: the daemon was not running.
- `restore-failed`: a legacy coordinator reported a completed restart with failed sessions.
- `coordinator-failed`: the restart or session recovery failed. A successor daemon may already be running.
- `launch-error`: the coordinator could not start, exited, or stopped reporting before a final status. The daemon may already be stopped. Read the status file if it exists.

The `outcome` of a `run-end` is one of:

- `complete`: the run reached its end with no failed restart or restore. Daemons that were not running count as skipped.
- `stopped`: a daemon failed, and the run stopped.
- `refused`: an option, a name or a selection was not valid, or `--force` was omitted for a restart without a terminal or a JSON restart that required confirmation.
- `declined`: the user answered no.
- `empty`: no daemon was selected.
- `error`: the prompt or another step failed.

The log holds no environment values, no error text from other processes and no log excerpts.
If a line cannot be written, the command prints one warning and continues. The file is not rotated.

The run stops at the first daemon whose restart fails or that reports a session it could not restore.
Later daemons are not touched. The command prints the status file of the failed daemon and each failed session file, and exits with code 1.
Read the status file. Keep restored sessions running and do not reopen failed sessions before retrying.
Retry incomplete recovery with `prime-agent restart --force --daemon-socket <path>` using the same socket.
While the recovery daemon and incomplete sessions still exist and no restore step has an unknown outcome, the coordinator retries unfinished steps only. If recovery was into the predecessor or an older successor, a successful retry restores sessions but another restart is needed.
When the recovery daemon is the predecessor or an older successor, every failed restore step counts as having an unknown outcome. Its manifest is then archived and the step is never replayed.
A failed restore reports the path of its retained recovery manifest. If a retry completes no new step, the coordinator reports failure and archives the manifest instead of blocking the next restart.
When the restart coordinator runs and finds a manifest that cannot be retried (for example, its format is invalid, the daemon or a session is gone, or a restore outcome is unknown), it moves the manifest to a timestamped sibling file, prints its exact path for inspection, and proceeds with normal restart behavior. The `restart` command selects only reachable daemons, so it cannot archive a manifest for a target that is already unreachable at selection time. Review that file and the session files before manually resuming any lost work. There is no automatic rollback.
When the command runs inside a session of the daemon it restarts, that daemon goes last.
If the command stops with that daemon, the log keeps the lines already written and has no `run-end`; the coordinator's status file remains.

## Benchmarks

From `packages/coding-agent`:

```sh
npx tsx test/daemon-multiclient-bench.ts
npx tsx test/daemon-multiclient-bench.ts --generated-session-mib 100
npx tsx test/daemon-multiclient-bench.ts --generated-session-mib 500
npx tsx test/daemon-multiclient-bench.ts --session-file /path/to/session.jsonl
PRIME_AGENT_STRESS_WORKERS=50 npx tsx ../../node_modules/vitest/dist/cli.js --run test/daemon-supervisor-process.test.ts -t "hosts resident roots"
```

The benchmark compares fanout and attach paths, including serialization count, throughput, elapsed time, and sampled RSS. The stress case starts many resident roots and verifies that their schedules advance independently while sessions are busy.
