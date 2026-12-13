# Long-Running and Background Agents

Prime Agent combines daemon-backed session workers with persistent state, scheduled prompts, direct agent messaging, goals, and bounded autonomous continuations. These features serve different purposes but share the same session and worker runtime.

## Runtime Flow

```mermaid
flowchart TD
    client["TUI or CLI client"]
    peer["Peer agent or retained subagent"]
    supervisor["Daemon supervisor<br/>routing + attachments"]

    subgraph worker["Resident session worker"]
        heartbeat["User + RLM heartbeats"]
        schedule["One-time + cron schedules"]
        goal["Persistent goal"]
        autonomous["Autonomous mode"]
        policy["Continuation policy"]
        queue["Session prompt queue"]
        session["AgentSession"]
        kernel["Persistent Python kernel"]
        children["RLM child sessions"]

        heartbeat --> queue
        schedule --> queue
        goal --> policy
        autonomous --> policy
        policy --> queue
        queue --> session
        session --> kernel
        session <--> children
    end

    artifacts["JSONL transcript + session artifacts"]

    client <-->|"attach · detach · commands"| supervisor
    peer -->|"direct message"| supervisor
    supervisor --> queue
    session --> artifacts
    artifacts -. "restore after restart" .-> session
```

The client can detach at any point. The resident worker continues to own the queue, schedules, session, kernel, descendants, and persisted state.

## Daemon-Backed Sessions

Normal interactive sessions run in resident worker processes managed by a local supervisor. The worker owns the root session, its Python kernel, scheduled jobs, and RLM descendants.

Closing the terminal UI detaches the client; it does not stop the worker. List and reconnect to active agents with:

```bash
prime-agent list
prime-agent attach <agent>
```

Other lifecycle commands are:

```bash
prime-agent agents                  # Open the agents view
prime-agent rename <agent> <name>   # Give an agent a stable readable name
prime-agent stop <agent>            # Stop one agent
prime-agent delete <agent>          # Delete a closed saved session
prime-agent status                  # Inspect background services
prime-agent doctor [--fix]          # Diagnose or repair service state
prime-agent shutdown [--force | --socket <path>] [--json]  # Stop all background services or one reachable daemon
```

`prime-agent delete <agent>` matches saved top-level sessions by exact name, full ID, or an ID prefix of at least 8 characters. The 12-character ID shown by `list` is the end of the ID, not an accepted prefix. Stop a running session first. Deletion refuses unacknowledged mesh messages or unreadable mesh counts for the session and its descendants and requires a reachable daemon. The CLI infers the daemon's mesh directory from its own agent directory. The check assumes the CLI and daemon share an agent directory; when PRIME_AGENT_CODING_AGENT_DIR resolves to a non-default directory or --daemon-socket (including --socket) is used, absent mesh enrollment refuses deletion. The mesh check runs before deletion and is not atomic with it; a message that arrives in between is lost. The daemon removes the transcript and artifacts, cancels scheduled jobs, and removes mesh enrollment.

Workers persist transcripts as JSONL and store feature-specific state under the session artifact directory. A worker or supervisor restart can recover session state and schedules and rehydrate retained completed RLM children without treating a terminal client as the owner of the work.

Daemon workers are process-isolated for lifecycle and failure containment, not security-sandboxed. They normally run with the same operating-system permissions as the client.

## Agent-to-Agent Communication

The daemon routes direct messages between active sessions and retained daemon-backed subagents. From a shell:

```bash
prime-agent send <agent> "Please verify the latest migration"
```

`prime-agent send` is refused in Cotal mode and has no mesh path. See [Mesh Agent Messaging](daemon.md#mesh-agent-messaging).

From the Python kernel, use the preloaded `agent_observe` and `agent_message` Python skills:

```python
roster = await agent_observe.list_agents()
receipt = await agent_message.send(
    "Recheck the endpoint after the latest edit",
    receiver_role="sibling",
    receiver_name="api-reviewer",
)
print(receipt["deliveryStatus"])
```

For the current parent's direct RLM children, prefer the parent-scoped registry:

```python
children = await rlm.list_subagents()
child = next(item for item in children if item.session_name == "api-reviewer")
await agent_message.send(
    "Continue with the updated diff",
    receiver_role="child",
    receiver_name=child.session_name,
)
```

Messages use steering delivery by default. With Cotal, `can_wait=True` can defer an uncorrelated message to a separate follow-up run after the target becomes idle. After a user stop, a held message waits until the user or another input resumes the session. Messages to parents or children and correlated replies still steer. Native messaging or an older peer falls back to steering.

Set `"agentMessageCanWait": false` in the daemon's global `settings.json` to make new marked messages steer, or `true` (the default) to restore marked delivery. Any value other than `true` counts as off. The setting applies on the next settings re-read, normally in 1 to 5 minutes, and later during an update or shutdown. Downgraded new marked sends report `schedulingFallback: "steer"`; native messages still steer. A held message keeps its mark only while it stays in the supervisor's in-memory mesh queue. Any redelivery through intake while off, including after a session close or supervisor restart, becomes one plain steer, in arrival order among steers (so it can pass held messages that are still marked), without early acknowledgement, deletion or bulk replay.

With native messaging, a receipt is `delivered` when the message reached an idle target's context, or `queued` when accepted for later steering delivery.
With Cotal, a successful send returns `stored`, a stream sequence and a Cotal ID. This proves broker storage, not delivery to the target.
`agent_message.send("all", message)` broadcasts only within the family roster. The daemon derives sender identity and enforces message-size, rate, and pending-queue limits.

## Heartbeats and Scheduled Prompts

Prime Agent has three related scheduling surfaces:

| Surface | Owner | Purpose |
|---|---|---|
| `/heartbeat` | User | One visible recurring instruction for the current session. |
| `rlm_heartbeat` | Agent | Multiple programmatically managed recurring instructions internal to the current session. |
| `prime-agent schedule` | User or automation | General one-time or cron prompts targeted at an agent. |

### User heartbeat

Create and manage the current session's visible heartbeat:

```text
/heartbeat every 10m Check the deployment and report meaningful changes
/heartbeat status
/heartbeat pause
/heartbeat resume
/heartbeat clear
```

Heartbeat delivery defaults to steering active work. Add `--follow-up` when the recurring prompt should wait until the current turn finishes. Use `/heartbeats` to inspect and manage both user and agent-created heartbeats.

### Agent-created RLM heartbeats

An agent can create several internal heartbeats programmatically:

```python
first = await rlm_heartbeat.create(
    "check whether the test run finished",
    interval="5m",
    label="tests",
)
second = await rlm_heartbeat.create(
    "inspect the deployment status",
    interval="10m",
    label="deploy",
    delivery_mode="follow_up",
)

await rlm_heartbeat.list()
await rlm_heartbeat.update(first["heartbeat"]["id"], status="pause")
```

RLM heartbeats are distinct from the user's `/heartbeat`; the Python skill cannot replace or clear the user-owned heartbeat.

### General schedules

Schedule a one-time or recurring prompt for an addressable agent:

```bash
prime-agent schedule add worker "in 30m" -- "Check the benchmark result"
prime-agent schedule add worker "0 9 * * 1-5" -- "Review open work"
prime-agent schedule list --all
prime-agent schedule cancel <job-id>
```

Scheduled jobs are persisted per session and continue while the UI is detached. Due ticks are claimed before delivery so a crash does not replay an uncertain prompt, and missed ticks are coalesced rather than accumulated into an unbounded backlog.

## Persistent Goals

A goal is a durable objective that the harness continues to present across turns until it is complete, paused, budget-limited, errored, or cleared. Start one explicitly from the TUI:

```text
/goal Ship the release and verify every published artifact
/goal --budget 200000 Complete the repository migration
```

Manage its state with:

```text
/goal status
/goal pause
/goal resume
/goal clear
```

The model uses the kernel-side `goal` skill to inspect or finish the objective:

```python
state = await goal.get()
await goal.complete()
```

Stopping active work pauses an active goal with the reason "Paused by user stop until the next user prompt". Agent messages, background-command notices, heartbeats, scheduled prompts, and extension messages do not resume it. The next user prompt resumes it before that prompt runs, with no goal continuation ahead of the prompt. An interrupt that sends queued user steering redirects the goal instead, so the goal stays active. This pause survives restart. `/goal resume` and `/goal clear` still work; a goal paused with `/goal pause` does not resume automatically.

Goal state records token usage, elapsed time, continuation count, and an optional explicit token budget. The harness keeps prompting an active goal after ordinary assistant turns; only `goal.complete()` marks successful completion. Creating a persistent goal is an explicit user or host action, not something the agent should infer from every task.

## Autonomous Mode

Autonomous mode is a bounded host policy for runs where no human input is expected. Prime Agent adds follow-up continuations until configured quality gates pass or a continuation, turn, token, or wall-clock limit is reached.

Enable it in an interactive session. `/autonomous on` accepts the same budget
options as the CLI, so an interactive run can define its own budget instead of
stopping at the default three continuations:

```text
/autonomous on --max-continuations 10 --max-turns 40 --max-tokens 500000
/autonomous on --gate "npm run check" --gate-retries 2
/autonomous status
/autonomous off
```

Or configure a run from the CLI:

```bash
prime-agent \
  --autonomous \
  --autonomous-gate "npm run check" \
  --autonomous-max-turns 20 \
  "Implement and verify the requested change"
```

The slash-command flags (`--max-continuations`, `--max-turns`, `--max-tokens`,
`--timeout-ms`, `--gate`, `--gate-retries`, `--gate-timeout-ms`) accept both
`--flag <value>` and `--flag=<value>`, and the full CLI spellings such as
`--autonomous-max-continuations` work as aliases. Numeric values may use `,`
or `_` as digit separators (`--max-tokens 100,000,000,000`). The four budget
limits also accept `unlimited` to remove that cap; without gates, an unlimited
run only stops on an error or a manual abort, so pair unlimited budgets with a
quality gate. Named budget flags define the whole budget: any limit you do
not name becomes unlimited, so `/autonomous on --max-tokens 100,000` runs
until that token budget is spent. With no budget flags at all, the configured
or default limits still apply. Repeating `--gate` appends another gate.

While subagents are running, autonomous mode holds its timer-driven
continuations instead of re-prompting the waiting parent: child replies and
exit notices are the real wake-up signals, so idle status-check turns no
longer burn continuation budget. The held continuation is delivered once the
descendants settle, mirroring how goal continuations wait for subagent work.
Background `bash()` handles get the same treatment: while a handle is still
running, timer-driven goal and autonomous continuations pause without
spending budget. The last handle settling is the wake-up: its "Background
command finished" notice, when one is owed, is delivered first, then the held
continuation resumes behind it.
A slow keep-alive valve still fires one continuation per window of continuous
subagent activity so the parent can inspect and unblock hung children (for
example, stopped processes); the default window is 25 minutes and
`--subagent-keep-alive-ms 0` disables it. Keep the window below any
configured wall-clock budget so the valve fires before `--timeout-ms` caps
the run. A background `bash()` handle that never exits holds the pause
indefinitely by design — the handle settling, not a timer, is the wake-up —
and a user prompt always wakes the session immediately.

Autonomous mode supports limits for continuations, assistant turns, tokens, and wall-clock duration. Gate commands run before the session may finish; a failed gate returns its bounded output to the agent for another attempt. Prime Agent avoids rerunning the same failed gate when the workspace has not changed.

Goals and autonomous mode are complementary but different:

- a **goal** stores the objective and its progress state across turns;
- **autonomous mode** decides whether to inject another continuation based on evidence, gates, and limits.

## Compaction and Continuity

Automatic compaction handles context growth during long tasks. On overflow or near the configured threshold, Prime Agent summarizes older messages, retains recent context, and continues. The Python kernel persists through compaction, so variables, imports, helper functions, and task state remain available.

The agent can inspect or request compaction programmatically:

```python
await compact.status()
await compact.run("Preserve the failing tests and remaining migration steps")
```

Compaction is not a completion signal. It does not stop goals, autonomous continuations, heartbeats, or existing child sessions; later parent turns continue from the compacted context.

For lower-level process and recovery behavior, see [Daemon Architecture](daemon.md). For recursive child lifecycle details, see [RLM Programming Model](rlm.md) and [RLM Runtime Architecture](rlm-runtime.md).
