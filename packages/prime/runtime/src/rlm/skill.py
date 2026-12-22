"""Shared CLI and kernel import helpers for Prime Agent Python skills."""

from __future__ import annotations

import asyncio
import importlib.abc
import importlib.util
import inspect
import site
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any, Callable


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


def _add_project_skill_paths(roots: Sequence[str]) -> None:
    if not roots:
        return
    sites = set(site.getsitepackages())
    runtime = str(Path(__file__).resolve().parents[1])
    first = [*([] if runtime in sites else [runtime]), *roots]
    rest = [entry for entry in sys.path if entry not in first]
    last_site = max(
        (i for i, entry in enumerate(rest) if entry in sites or Path(entry).name == "site-packages"),
        default=len(rest) - 1,
    )
    sys.path[:] = [*rest[: last_site + 1], *first, *rest[last_site + 1 :]]


def prepare_skills(
    skill_names: Sequence[str],
    setup_hint: str,
    extra_paths: Sequence[str] = (),
) -> None:
    """Add trusted project skill roots after site-packages and register missing-skill hints."""
    global _missing_finder
    if _missing_finder is not None:
        _missing_finder.update({})

    _add_project_skill_paths(extra_paths)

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
    import tyro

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
