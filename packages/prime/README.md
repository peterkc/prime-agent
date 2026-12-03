# Prime Agent

Management network requests are off by default. See [Prime Agent privacy](docs/privacy.md) for what still connects and how to turn it off.

## Python tool

The `ipython` tool requires [uv](https://docs.astral.sh/uv/getting-started/installation/) to set up its Python runtime. Run:

```sh
prime-agent kernel setup
```

This creates `kernel-venv` in the agent folder. Prime does not install the runtime when a session starts.

If you set `PRIME_AGENT_KERNEL_VENV`, use an absolute path to a folder only Prime uses. Setup uses `uv sync` in exact mode, which removes packages outside the locked runtime from an existing environment. A relative path resolves against each process's working directory. Prime does not expand `~` in this variable.

Setup installs the Python runtime from the installed `prime-agent` package in editable mode, so the environment points to that package's runtime files. After updating `prime-agent`, rerun `prime-agent kernel setup` to sync its runtime and dependencies. An older runtime can still start without an error if its protocol version matches.

To use an existing compatible Python interpreter instead, set `PRIME_AGENT_KERNEL_PYTHON`.

## Python kernel limits

- **Shared session ID:** If two runtimes in the same Prime Agent process use the same persisted session ID, closing either one stops the other runtime's Python kernel without a final snapshot. The other runtime's `ipython` tool refuses calls until you reload it. Plan 2b addresses this limit.
- **External SIGINT:** Sending `SIGINT` to the Prime Agent process ends it without a final Python kernel snapshot. A first `SIGTERM` in a running mode follows pi's normal shutdown and allows the final snapshot to flush. Plan 2b addresses the `SIGINT` limit.
