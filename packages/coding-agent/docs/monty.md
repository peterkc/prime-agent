# Monty

`monty` runs a fresh script in a sandboxed subset of Python. It does not run a shell, install packages, or keep variables between calls. Enable it with `"monty": true` in [settings](settings.md) or select it explicitly, for example with `--tools monty,ipython`.

The Darwin arm64 standalone archive includes Monty. Other standalone binaries list `monty` when active, but calls fail with `Monty is unsupported on <platform>-<arch>`.

For a mounted read, pass `code` such as:

```python
from pathlib import Path
lines = Path("README.md").read_text().splitlines()
lines[:5]
```

By default `/workspace` shows the session's current directory. Use `mount` to select an existing directory. Mounting the session directory or a subfolder needs no extra tool. Mounting an outside directory requires an active read, ipython, or bash tool. Relative paths resolve from the session directory. Writes go to an in-memory overlay and disappear after the call. If a write or overlay allocation exceeds its quota, the operation fails without changing the host. The script may catch that refusal and continue. An uncaught refusal fails the call.

Use `await call(name, args)` only for tools active in the session. The same checks, hooks, exclusions and registered-secret masking apply as in `rlm.tools`. You cannot call `ipython`, `codemode`, `monty` or ACP MCP wrappers from the script. The overlay does not contain or undo the effects of tools you call. Results include the final status of nested calls. Within a run, only tools marked `executionMode: "parallel"` overlap, capped at 4 concurrent calls; tools marked `executionMode: "sequential"` or without an `executionMode` act as per-run barriers that wait for earlier calls to finish and hold later calls until they complete, so gathered calls to unmarked tools run one at a time. Sequential tools that Monty scripts call in the same session also wait for earlier sequential calls to finish across runs, even when a tool ignores cancellation. Cancelling a run cancels queued calls before they start and aborts running calls; a running tool that ignores abort keeps holding its slot or barrier until it stops or the run ends.

## Model-visible description

<!-- description:start -->
Run a fresh sandboxed Python script. Call a single tool directly. Use monty for batches of tool calls, filtering results, or reading mounted files. When ipython is active, use it for edits, shell commands, packages, Python skills, MCP, data analysis, long-running work, or Python state that must persist. Use text = await call(name, args) to call an active tool. Omitting args passes {}. The result is a masked string; a refusal or tool error raises a Python exception. The current directory or optional mount is an overlay at /workspace. Mounting the session directory or a subfolder needs no extra tool. Mounting an outside directory requires an active read, ipython, or bash tool. Writes disappear after the run; nested tool effects are not undone. Print output and the last value return as text. When the script ends, monty stops accepting calls and waits for admitted work within the wall deadline.
<!-- description:end -->

## Routing when Monty is active

When the built-in `ipython` tool is active alongside Monty, the native prompt replaces its entire guideline list. The replacement starts with the full routing rule below, then covers native tool calls, exclusions, MCP wrappers, and project environments. The RLM system prompt uses the full rule with IPython and only the first two sentences without it:

<!-- routing:start -->
Call a single tool directly. Use monty for batches of tool calls, filtering results, or reading mounted files. When ipython is active, use it for edits, shell commands, packages, Python skills, MCP, data analysis, long-running work, or Python state that must persist.
<!-- routing:end -->

When the built-in `codemode` tool is also active, the native prompt replaces only its first guideline. The remaining guidelines stay in order. The replacement is:

<!-- codemode-routing:start -->
Use monty for Python batches and filtering. Use codemode for JavaScript-specific work such as configured OpenAPI tools.
<!-- codemode-routing:end -->
