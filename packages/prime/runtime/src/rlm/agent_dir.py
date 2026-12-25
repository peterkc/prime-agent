"""Locate the pi-agent user folder, the same way for every kernel reader."""

from __future__ import annotations

import os
from pathlib import Path


def agent_dir() -> Path:
    raw = os.environ.get("PI_AGENT_CODING_AGENT_DIR")
    if not raw:
        home = os.environ.get("PI_AGENT_HOME") or Path.home() / ".pi-agent"
        raw = Path(home) / "agent"
    # resolve() so a relative env override reads auth.json from the right place,
    # not relative to the kernel's cwd.
    return Path(raw).expanduser().resolve()
