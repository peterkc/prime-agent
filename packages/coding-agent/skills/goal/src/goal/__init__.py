"""Prime Agent goal skill: read the persistent thread goal from the kernel.

All goal state lives in the TypeScript host; these functions are thin typed
wrappers over the generic host bridge (`rlm.host_request`). They only work
inside the Prime Agent Python kernel.
"""

from __future__ import annotations

from typing import Any

from rlm import host_request


async def get() -> dict[str, Any]:
    """Read the current thread goal.

    Returns a dict with `goal` (None when no goal is set), `remaining_tokens`,
    and `completion_budget_report` (always None in this release). The `goal` dict
    carries the objective, status, token budget, and token/elapsed-time usage.
    """
    return await host_request("goal.get")


async def create(objective: str, token_budget: int | None = None) -> dict[str, Any]:
    """Legacy control refused by the host. Use the interactive `/goal` editor."""
    return await host_request("goal.create")


async def complete() -> dict[str, Any]:
    """Legacy control refused by the host; this release cannot verify completion."""
    return await host_request("goal.complete")
