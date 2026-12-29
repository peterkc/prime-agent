# JSON Event Stream Mode

```bash
prime-agent --mode json "Your prompt"
```

Outputs all session events as JSON lines to stdout. Useful for integrating Prime Agent into other tools or custom UIs.

An `agent_end` event ends a turn, not necessarily the run. The stream stays open for subagents, pending quality gates, continuation turns, and running `bash()` handles. After a terminal provider error, the run skips waiting for its own handles but can still wait for subagents. The wait for a handle has no time limit. Text print mode reports the handle’s process number on stderr; JSON mode does not emit this notice. Use Ctrl-C to end the run and stop its command.

When the run detects that events may be missing, it prints a warning to stderr and exits with code 1. Examples are more than 8 MiB queued for a slow reader, or an interrupted connection to the daemon. A drop just before the run ends, or while an extension replaces the session, can go unnoticed, so exit code 0 does not guarantee complete output.

## Event Types

Events are defined in [`AgentSessionEvent`](../src/core/agent-session.ts):

```typescript
type AgentSessionEvent =
  | Exclude<AgentEvent, { type: "agent_end" }>
  | { type: "agent_end"; messages: AgentMessage[]; outcome?: "cancelled" | "retrying" }
  | { type: "session_action_update"; actions: SessionActionSnapshot }
  | { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
  | { type: "compaction_end"; reason: "manual" | "threshold" | "overflow"; result: CompactionResult | undefined; aborted: boolean; willRetry: boolean; errorMessage?: string }
  | { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string; cancelled?: true };
```

`session_action_update` emits literal queued actions separately from active scheduler work whenever either projection changes. `compaction_start` and `compaction_end` cover both manual and automatic compaction.

`agent_end` has `outcome: "retrying"` when automatic retry takes over; `auto_retry_start` or a failed or cancelled `auto_retry_end` follows. It has `outcome: "cancelled"` when the run was stopped. Without `outcome`, the last assistant message tells how the run ended. `cancelled: true` on `auto_retry_end` means that the retry was stopped, not that it failed. A stop after a `compaction_end` with `willRetry: true`, but before that retry starts, sends a second `compaction_end` with `aborted: true`.

Base events from [`AgentEvent`](../../agent/src/types.ts):

```typescript
type AgentEvent =
  // Agent lifecycle
  | { type: "agent_start" }
  | { type: "agent_end"; messages: AgentMessage[] }
  // Turn lifecycle
  | { type: "turn_start" }
  | { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
  // Message lifecycle
  | { type: "message_start"; message: AgentMessage }
  | { type: "message_update"; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
  | { type: "message_end"; message: AgentMessage }
  // Tool execution
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: any }
  | { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean };
```

## Message Types

Base messages from [`packages/ai/src/types.ts`](../../ai/src/types.ts):
- `UserMessage` (line 134)
- `AssistantMessage` (line 140)
- `ToolResultMessage` (line 152)

Extended messages from [`packages/coding-agent/src/core/messages.ts`](../src/core/messages.ts):
- `BashExecutionMessage` (line 29)
- `CustomMessage` (line 46)
- `BranchSummaryMessage` (line 55)
- `CompactionSummaryMessage` (line 62)

## Output Format

Each line is a JSON object. The first line is the session header:

```json
{"type":"session","version":3,"id":"uuid","timestamp":"...","cwd":"/path"}
```

Followed by events as they occur:

```json
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"assistant","content":[],...}}
{"type":"message_update","message":{...},"assistantMessageEvent":{"type":"text_delta","delta":"Hello",...}}
{"type":"message_end","message":{...}}
{"type":"turn_end","message":{...},"toolResults":[]}
{"type":"agent_end","messages":[...]}
```

## Example

```bash
prime-agent --mode json "List files" 2>/dev/null | jq -c 'select(.type == "message_end")'
```
