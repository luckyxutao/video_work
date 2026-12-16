"""Runtime data directory shared by persistent stores.

All user data (history, tasks, bookmarks, cached previews/icons) lives in a
single `data/` directory at the project root. Override it with the
VIDEO_WORK_DATA_DIR environment variable.
"""

from __future__ import annotations

import os
import shutil
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = BASE_DIR.parent


def _resolve_data_dir() -> Path:
    configured = os.environ.get("VIDEO_WORK_DATA_DIR", "").strip()
    path = (
        Path(configured).expanduser()
        if configured
        else PROJECT_ROOT / "data"
    )
    path = path.resolve()
    path.mkdir(parents=True, exist_ok=True)
    return path


DATA_DIR = _resolve_data_dir()
PREVIEWS_DIR = DATA_DIR / "previews"
FAVICONS_DIR = DATA_DIR / "favicons"


def migrate_legacy_file(name: str) -> Path:
    """Return DATA_DIR/<name>, copying backend/<name> once if it only exists there."""
    target = DATA_DIR / name
    legacy = BASE_DIR / name
    if not target.exists() and legacy.is_file():
        try:
            shutil.copy2(legacy, target)
        except OSError:
            pass
    return target
