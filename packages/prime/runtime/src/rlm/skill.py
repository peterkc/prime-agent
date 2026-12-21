"""Shared CLI and kernel import helpers for Prime Agent Python skills."""

from __future__ import annotations

import asyncio
import importlib.abc
import importlib.util
import inspect
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Callable

import tyro


class _MissingSkillFinder(importlib.abc.MetaPathFinder):
    """Tail finder that turns uninstalled declared Python skills into actionable setup errors."""

    def __init__(self) -> None:
        self._missing: dict[str, str] = {}

    def update(self, missing: dict[str, str]) -> None:
        self._missing = dict(missing)

    def find_spec(
        self,
        fullname: str,
        path: Sequence[str] | None,
        target: Any = None,
    ) -> Any:
        root = fullname.split(".", 1)[0]
        hint = self._missing.get(root)
        if hint is not None:
            raise ModuleNotFoundError(
                f"Python skill {root!r} is not installed in the kernel environment. {hint}",
                name=root,
            )
        return None


_missing_finder: _MissingSkillFinder | None = None


def prepare_skills(skill_names: Sequence[str], setup_hint: str) -> None:
    """Register actionable missing-module hints for declared Python skills without installing anything."""
    global _missing_finder
    if _missing_finder is not None:
        _missing_finder.update({})

    missing: dict[str, str] = {}
    for name in skill_names:
        if not name or not name.isidentifier():
            continue
        if importlib.util.find_spec(name) is None:
            missing[name] = setup_hint

    if not missing:
        return
    if _missing_finder is None:
        _missing_finder = _MissingSkillFinder()
    _missing_finder.update(missing)
    if _missing_finder in sys.meta_path:
        sys.meta_path.remove(_missing_finder)
    sys.meta_path.append(_missing_finder)


async def run_cli(func: Callable[..., Any], prog: str | None = None) -> None:
    """Parse CLI arguments for a skill function and print a non-None result."""
    result = tyro.cli(func, prog=prog)  # ty: ignore[invalid-type-form] -- tyro accepts functions as CLI targets.
    if inspect.isawaitable(result):
        result = await result
    if result is not None:
        print(result)


def cli() -> None:
    """Run `<skill>.run` for a console script named exactly after the skill import."""
    prog = Path(sys.argv[0]).stem
    try:
        module = __import__(prog)
    except ImportError as exc:
        raise RuntimeError(
            f"Could not import Python skill module {prog!r}. "
            "The console-script name must match the skill import name exactly; "
            "use underscores instead of dashes."
        ) from exc
    run = getattr(module, "run", None)
    if not callable(run):
        raise RuntimeError(f"{prog} does not expose a callable run()")
    asyncio.run(run_cli(run, prog=prog))
