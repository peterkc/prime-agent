---
name: goal
description: Read the thread goal and its token usage from the Python REPL. Goal controls require the user's interactive editor.
---

# Goal

Use `await goal.get()` to read the saved goal. The result includes `goal` (or
`None`), `remaining_tokens`, and `completion_budget_report`. The report is always
`None` in this release. The goal carries its objective, status, token budget,
token usage, elapsed time, and timestamps.

A goal starts only after the user reviews and confirms it with `/goal` in a
supported interactive editor. Do not start, change, re-arm, or resume a goal from
the REPL. `goal.create()` is refused. This release cannot verify completion;
`goal.complete()` is also refused. Report what you achieved and what remains.

When the host says the current turn is report-only, give progress, remaining work,
and a next step without calling tools or starting more work.
