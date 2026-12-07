# Questionnaire

The built-in `questionnaire` tool asks one or more questions. It is enabled by default.
An explicit tool allowlist must include `questionnaire` to enable it.
Non-interactive sessions without a UI return an error.

## Form

Pass a `questions` array. Each question has:

- `id`: a unique, non-empty string.
- `label`: an optional tab label. The default is `Q1`, `Q2`, and so on.
- `prompt`: non-empty question text.
- `options`: an array of `{ value, label, description?, recommended? }` objects.
  Values must be unique within the question.
- `allowOther`: whether the user can type an answer. The default is `true`.

An option with `recommended: true` displays `— Recommended` after its label.
At most one option per question can be recommended.
A question with no options must allow a typed answer.
The tool rejects invalid forms before requesting input or writing session entries.

```json
{
  "questions": [
    {
      "id": "scope",
      "label": "Scope",
      "prompt": "Which scope should we use?",
      "options": [
        { "value": "small", "label": "Keep the change small", "recommended": true },
        { "value": "large", "label": "Include the larger change" }
      ],
      "allowOther": true
    }
  ]
}
```

Before a material choice, the assistant should explain verified facts, trade-offs,
its recommendation, and uncertainty. Call this tool alone in an assistant turn.

## Clients and controls

The local TUI shows question tabs, Submit, and Defer. Selecting an answer advances
to the next unanswered question. Submit requires an answer to every question.
Cancel ends the form without submitting. There is no response deadline.

The form uses configurable keybindings: `tui.input.tab` or
`tui.editor.cursorRight` moves forward, `tui.editor.cursorLeft` moves back,
`tui.select.up` and `tui.select.down` choose options, `tui.select.confirm` confirms,
and `tui.select.cancel` cancels or returns from typed input.

A daemon-attached TUI uses the same component when every attached UI client
advertises `questionnaire_ui`. RPC, older clients, older daemons, and mixed UI
client sets keep the standard select/input dialogs with a review and edit step.
A client-set change cancels a pending native request and falls back to those
dialogs. An aborted call ends cancelled. Invalid native replies end cancelled
with an error note and never submit answers.

Extensions can call `ctx.ui.questionnaire(form, opts?)`, where `form` contains
parsed `questions` and saved `answers` keyed by question ID. Each saved answer
has `value` and `wasCustom`. The method returns `{ status, answers }`, or
`undefined` when the client needs the standard dialogs. `opts.signal` dismisses
a pending form.

## Results and saved progress

Results include model-facing text and `details` with `questions`, ordered
`answers`, and `cancelled`. Each answer has `id`, `value`, `label`, and
`wasCustom`. An offered answer also has its one-based `index`.

Defer does not submit. It returns `deferred: true`, `retry` with `available` and
`savedAnswers`, and `terminate: true`. Its text lists the questions in chat.
Only completed answers are saved. Unconfirmed typed text is not saved.
The assistant must wait for the user's next instruction before reopening.

Saved progress uses `questionnaire_retry_state` version 1 custom session entries.
The form key and entry format match the previous extension. An identical form
restores saved answers on the current session branch. Submit and Cancel clear
saved progress. Changed question text, options, or labels produce a different
form key.

A valid form emits `questionnaire:needs_input` once on the shared extension event
bus. Extensions such as terminal alerts can keep listening for this event.

## Review deferred forms

After you defer a form, the **Questions** group below the editor shows the open
forms on the current branch. Press Down at the end of the draft or Alt+A to
focus the manage tray. When both groups are visible, use Left and Right to move
between them. Press Enter on Questions to open a list below the tray. Each row
shows the form title and when it was asked. Select a form to read the agent’s
message before the questionnaire, followed by the questions and options.
The message uses the same Markdown formatting as chat. Use Page Up and Page Down
to scroll inside the panel. If the panel says **Message shortened**, see chat
for the full text. When many forms are open, the list counts older messages it
omits. You can still review and act on those forms.

Choose **Reply** to put a `Re: <form title> [<form ID>] — ` reference before any
existing draft. The ID distinguishes forms with the same title. Nothing is sent
until you send the message. The form is marked answered when the session receives
a message that still contains the reference, not when it queues the message. If
you remove the reference or the message never arrives, the form stays open. If
two queued messages contain the same reference, the first one delivered closes
the form.

Two trial actions are available. **Discuss in chat** uses the same reply flow and
prefills a request to walk through the decision again. **Open as Markdown** saves
one file per form in the session’s artifact folder under `questions/`. Without a
local session file, it saves to `session-artifacts/<sessionId>/questions/` next
to the client’s sessions directory. The file includes the full agent message,
when available. The action replaces the previous export and tries to open the
file on macOS or Linux. It shows the path after a successful export. Exporting
does not close the form.

Choose **Mark answered** if you already answered, or **Dismiss** if no answer is
needed. Escape returns to the list and then to the editor. Submitting the
identical form also removes it. Cancel and chat replies without a reference do not.

The tray tracks only new deferrals. Identical forms share one open item on a
branch. Moving to a point before a deferral or its closure restores the state
at that point. Returning in `/tree` to the deferred questionnaire’s own tool
result removes the form from Questions. Ask for the same form again and defer
it to add it back. Marking or dismissing a form does not remove saved retry answers.

## Extension cutover

A loaded extension tool named `questionnaire` still overrides the built-in.
Existing installations therefore keep their extension behavior until the owner
removes or disables that extension after a release. No extension or user
configuration is changed automatically. Existing version 1 saved progress can
be reopened by the native tool after that separately approved cutover.
