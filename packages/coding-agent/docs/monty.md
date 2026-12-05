# Monty

`monty` runs a fresh script in a sandboxed subset of Python. It does not run a shell, install packages, or keep variables between calls. Enable it with `"monty": true` in [settings](settings.md) or select it explicitly, for example with `--tools monty,ipython`.

For a mounted read, pass `code` such as:

```python
from pathlib import Path
lines = Path("README.md").read_text().splitlines()
lines[:5]
```

By default `/workspace` shows the session's current directory. Use `mount` to select an existing directory. Mounting the session directory or a subfolder needs no extra tool. Mounting an outside directory requires an active read, ipython, or bash tool. Relative paths resolve from the session directory. Writes go to an in-memory overlay and disappear after the call. If a write or overlay allocation exceeds its quota, the operation fails without changing the host. The script may catch that refusal and continue. An uncaught refusal fails the call.

Use `await call(name, args)` only for tools active in the session. The same checks, hooks, exclusions and registered-secret masking apply as in `rlm.tools`. You cannot call `ipython`, `codemode`, `monty` or ACP MCP wrappers from the script. The overlay does not contain or undo the effects of tools you call. Results include the final status of nested calls.

## Model-visible description

<!-- description:start -->
Run a fresh sandboxed Python script. Call a single tool directly. Use monty for batches of tool calls, filtering results, or reading mounted files. When ipython is active, use it for edits, shell commands, packages, Python skills, MCP, data analysis, long-running work, or Python state that must persist. Use text = await call(name, args) to call an active tool. Omitting args passes {}. The result is a masked string; a refusal or tool error raises a Python exception. The current directory or optional mount is an overlay at /workspace. Mounting the session directory or a subfolder needs no extra tool. Mounting an outside directory requires an active read, ipython, or bash tool. Writes disappear after the run; nested tool effects are not undone. Print output and the last value return as text. When the script ends, monty stops accepting calls and waits for admitted work within the wall deadline.
<!-- description:end -->

## Routing when Monty is active

With IPython active, the RLM system prompt and IPython guidelines use the full rule. Without IPython, the prompt includes only the first two sentences:

<!-- routing:start -->
Call a single tool directly. Use monty for batches of tool calls, filtering results, or reading mounted files. When ipython is active, use it for edits, shell commands, packages, Python skills, MCP, data analysis, long-running work, or Python state that must persist.
<!-- routing:end -->

When codemode is also active, its first guideline is:

<!-- codemode-routing:start -->
Use monty for Python batches and filtering. Use codemode for JavaScript-specific work such as configured OpenAPI tools.
<!-- codemode-routing:end -->
