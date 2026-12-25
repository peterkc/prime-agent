# Configuration

Pi supports user-level and project configuration. The user agent directory defaults to `agent` under the product home (`PI_AGENT_HOME`, `~/.pi-agent` when unset). The project configuration directory defaults to `.prime/agent` under the working directory. At your home folder, or where `.prime` links there, there is no default project directory: `~/.prime/agent` is not read as project configuration, and local project changes are refused. Settings and sign-ins in the old default user folder, `~/.prime/agent`, are not moved, so the first start looks like a fresh profile. Protected project settings, including the [session directory](sessions.md#control-session-storage), apply only after the final [project trust decision](security.md#understand-project-trust) allows them.

In interactive mode, use `/settings` to change common preferences. For other options, ask Pi to update the configuration or edit the relevant files directly. Run `/reload` after manually changing settings, keybindings, instructions, or resources.

## Agent directory

The agent directory is shown as `<agent-dir>` below. Set its location with the `PI_AGENT_CODING_AGENT_DIR` environment variable or the SDK's [`agentDir`](sdk.md) option.

| Path | Responsibility |
|---|---|
| `<agent-dir>/settings.json` | User-level [settings](settings.md), including preferences, defaults, resource paths, and Pi package declarations. |
| `<agent-dir>/keybindings.json` | Custom terminal UI and application [keybindings](keybindings.md). |
| `<agent-dir>/mcp.json` | [MCP servers](mcp.md) available in every project. |
| `<agent-dir>/models.json` | [Compatible endpoints, models, and model overrides](models.md#configure-a-compatible-endpoint). |
| `<agent-dir>/auth.json` | Saved API keys and OAuth credentials. |
| `<agent-dir>/AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, or `CLAUDE.MD` | User instructions applied across working directories. |
| `<agent-dir>/SYSTEM.md` | Replaces Pi’s default system prompt. |
| `<agent-dir>/APPEND_SYSTEM.md` | Adds instructions to Pi’s system prompt. |
| `<agent-dir>/extensions/` | User [extensions](extensions.md). |
| `<agent-dir>/skills/` | User [skills](skills.md) and supporting files. |
| `<agent-dir>/prompts/` | User [prompt templates](prompt-templates.md) exposed as slash commands. |
| `<agent-dir>/themes/` | User [theme](themes.md) files. |

## Project `.prime/agent` directory

| Path | Responsibility |
|---|---|
| `.prime/agent/settings.json` | Project-level [settings](settings.md), resource paths, and Pi package declarations. |
| `.prime/agent/mcp.json` | Project [MCP servers](mcp.md). |
| `.prime/agent/SYSTEM.md` | Replaces the system prompt for the project. |
| `.prime/agent/APPEND_SYSTEM.md` | Adds project-specific instructions to the system prompt. |
| `.prime/agent/extensions/` | Project extensions. |
| `.prime/agent/skills/` | Project skills and supporting files. |
| `.prime/agent/prompts/` | Project prompt templates exposed as slash commands. |
| `.prime/agent/themes/` | Project theme files. |

For `SYSTEM.md` and `APPEND_SYSTEM.md`, the trusted project file takes precedence over the corresponding agent-directory file. Files with the same name are not combined.

## Context files

Context files are separate from project `.prime/agent` configuration. Pi loads them from the agent directory, the working directory, and its parent directories. A context file applies whenever Pi runs in its directory or anywhere below it.

An `AGENTS.override.md` replaces `AGENTS.md` or `CLAUDE.md` only in the same directory. It does not suppress context files from the agent directory or other directories.

Context-file discovery does not require project trust.
