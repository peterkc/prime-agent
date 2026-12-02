# Prime Agent

## Python tool

The `ipython` tool requires [uv](https://docs.astral.sh/uv/getting-started/installation/) to set up its Python runtime. Run:

```sh
prime-agent kernel setup
```

This creates `kernel-venv` in the agent folder (or `PRIME_AGENT_KERNEL_VENV` if set). Prime does not install the runtime when a session starts. To use an existing compatible Python interpreter, set `PRIME_AGENT_KERNEL_PYTHON`.
