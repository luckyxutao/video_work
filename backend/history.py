"""Durable download history.

Records are written when a download finishes and are kept even after the
task or the downloaded file is removed, so the app can tell whether a link
was downloaded before.
"""

from __future__ import annotations

import json
import os
import threading
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from paths import migrate_legacy_file

BASE_DIR = Path(__file__).resolve().parent
HISTORY_STORE = migrate_legacy_file("history.json")
MAX_RECORDS = 1000
MEDIA_SUFFIXES = (".m3u8", ".m3u", ".mpd")


def _url_identity(url: Any) -> str:
    """Comparison key for a URL.

    HLS/DASH manifest URLs usually carry expiring tokens in the query
    string, so the query is ignored for them; the same video is recognised
    after the token is refreshed.
    """
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    path = parts.path or ""
    scheme = parts.scheme.lower()
    netloc = parts.netloc.lower()
    if path.lower().endswith(MEDIA_SUFFIXES):
        return urlunsplit((scheme, netloc, path, "", ""))
    return urlunsplit((scheme, netloc, path, parts.query, ""))


def _file_size(path: Path) -> int | None:
    try:
        return path.stat().st_size
    except OSError:
        return None


class HistoryStore:
    def __init__(self, path: Path = HISTORY_STORE) -> None:
        self._path = path
        # Only backfill finished tasks the first time the store is created;
        # records the user deleted deliberately must stay deleted.
        self.was_missing = not path.exists()
        self._lock = threading.Lock()
        self._records: list[dict[str, Any]] = []
        self._load()

    def _load(self) -> None:
        try:
            raw = json.loads(self._path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, list):
            return
        for item in raw:
            if (
                isinstance(item, dict)
                and item.get("url")
                and item.get("filepath")
            ):
                item.setdefault("id", uuid.uuid4().hex[:12])
                self._records.append(item)

    def _persist_locked(self) -> None:
        tmp = self._path.with_suffix(".json.tmp")
        try:
            tmp.write_text(
                json.dumps(self._records, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(tmp, self._path)
        except OSError:
            pass

    def _trim_locked(self) -> None:
        if len(self._records) > MAX_RECORDS:
            self._records.sort(
                key=lambda record: record.get("finished_at") or 0,
                reverse=True,
            )
            del self._records[MAX_RECORDS:]

    def record(self, task: Any) -> None:
        """Save or refresh the record for a finished task."""
        filepath = getattr(task, "filepath", None)
        if not filepath:
            return
        path = Path(filepath)
        url = str(getattr(task, "url", "") or "").strip()
        identity = _url_identity(url)
        entry = {
            "task_id": getattr(task, "id", None),
            "url": url,
            "title": getattr(task, "title", None),
            "format_label": getattr(task, "format_label", None),
            "filename": path.name,
            "filepath": str(path),
            "save_dir": str(path.parent),
            "size": _file_size(path),
            "finished_at": time.time(),
        }
        with self._lock:
            existing = next(
                (
                    record
                    for record in self._records
                    if record.get("task_id") == entry["task_id"]
                    or (
                        _url_identity(record.get("url")) == identity
                        and record.get("filepath") == str(path)
                    )
                ),
                None,
            )
            if existing is not None:
                existing.update(entry)
                existing.setdefault("id", uuid.uuid4().hex[:12])
            else:
                entry["id"] = uuid.uuid4().hex[:12]
                self._records.append(entry)
            self._trim_locked()
            self._persist_locked()

    def seed(self, task: Any) -> None:
        """Import a pre-existing finished task without refreshing its time."""
        filepath = getattr(task, "filepath", None)
        if not filepath:
            return
        path = Path(filepath)
        url = str(getattr(task, "url", "") or "").strip()
        identity = _url_identity(url)
        with self._lock:
            known = any(
                record.get("task_id") == getattr(task, "id", None)
                or (
                    _url_identity(record.get("url")) == identity
                    and record.get("filepath") == str(path)
                )
                for record in self._records
            )
            if known:
                return
            self._records.append(
                {
                    "id": uuid.uuid4().hex[:12],
                    "task_id": getattr(task, "id", None),
                    "url": url,
                    "title": getattr(task, "title", None),
                    "format_label": getattr(task, "format_label", None),
                    "filename": path.name,
                    "filepath": str(path),
                    "save_dir": str(path.parent),
                    "size": _file_size(path),
                    "finished_at": getattr(task, "created_at", None)
                    or time.time(),
                }
            )
            self._trim_locked()
            self._persist_locked()

    def list(self, url: str | None = None) -> list[dict[str, Any]]:
        target = _url_identity(url) if url else None
        with self._lock:
            records = [dict(record) for record in self._records]
        if target:
            records = [
                record
                for record in records
                if _url_identity(record.get("url")) == target
            ]
        records.sort(
            key=lambda record: record.get("finished_at") or 0, reverse=True
        )
        for record in records:
            path = record.get("filepath")
            exists = bool(path and Path(path).is_file())
            record["file_exists"] = exists
            if exists:
                record["size"] = _file_size(Path(path))
        return records

    def get(self, record_id: str) -> dict[str, Any] | None:
        with self._lock:
            for record in self._records:
                if record.get("id") == record_id:
                    return dict(record)
        return None

    def remove(self, record_id: str) -> bool:
        with self._lock:
            before = len(self._records)
            self._records = [
                record
                for record in self._records
                if record.get("id") != record_id
            ]
            if len(self._records) == before:
                return False
            self._persist_locked()
            return True


history_store = HistoryStore()
