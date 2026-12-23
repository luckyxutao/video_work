"""Search term manager: SQLite storage, paste parsing, usage calendar and stats."""

from __future__ import annotations

import json
import re
import sqlite3
import threading
import time
import unicodedata
import uuid
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel

from paths import DATA_DIR

DB_PATH = DATA_DIR / "search_terms.db"

MAX_TERM_LEN = 50
MAX_NOTE_LEN = 1000
MAX_BATCH_NOTE_LEN = 100
MAX_PASTE_ENTRIES = 2000
MAX_PASTE_BYTES = 200 * 1024

SOURCE_ORDER = ("manual", "paste", "analysis")
SPLIT_MODE_LINE = "line"
SPLIT_MODE_DELIMS = "line+delims"
_DELIM_RE = re.compile(r"[,，、;；\s]+")

SCHEMA = """
CREATE TABLE IF NOT EXISTS terms (
  id            TEXT PRIMARY KEY,
  term          TEXT NOT NULL,
  norm_term     TEXT NOT NULL UNIQUE,
  note          TEXT NOT NULL DEFAULT '',
  use_count     INTEGER NOT NULL DEFAULT 0,
  last_used_at  REAL,
  created_at    REAL NOT NULL,
  updated_at    REAL NOT NULL,
  archived_at   REAL
);

CREATE TABLE IF NOT EXISTS source_batches (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('manual', 'paste', 'analysis')),
  label       TEXT NOT NULL DEFAULT '',
  raw_text    TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}',
  item_count  INTEGER NOT NULL DEFAULT 0,
  created_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS term_sources (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  term_id     TEXT NOT NULL REFERENCES terms(id) ON DELETE CASCADE,
  batch_id    TEXT REFERENCES source_batches(id) ON DELETE SET NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('manual', 'paste', 'analysis')),
  detail      TEXT NOT NULL DEFAULT '{}',
  created_at  REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_term_sources_term ON term_sources(term_id);
CREATE INDEX IF NOT EXISTS idx_term_sources_kind ON term_sources(kind);

CREATE TABLE IF NOT EXISTS usage_daily (
  term_id  TEXT    NOT NULL REFERENCES terms(id) ON DELETE CASCADE,
  date     TEXT    NOT NULL,
  count    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (term_id, date)
);
CREATE INDEX IF NOT EXISTS idx_usage_daily_date ON usage_daily(date);

CREATE TABLE IF NOT EXISTS app_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS todos (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  note          TEXT NOT NULL DEFAULT '',
  due_date      TEXT,
  done          INTEGER NOT NULL DEFAULT 0,
  created_at    REAL NOT NULL,
  updated_at    REAL NOT NULL,
  completed_at  REAL
);
CREATE INDEX IF NOT EXISTS idx_todos_done ON todos(done);
"""


MAX_TODO_TITLE_LEN = 200
MAX_TODO_NOTE_LEN = 2000
BACKUP_INTERVAL_DAYS = 7
BACKUP_META_KEY = "search_terms_last_backup_at"
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class _Unset:
    pass


UNSET = _Unset()


class DuplicateTerm(Exception):
    def __init__(self, existing_id: str, message: str, archived: bool) -> None:
        super().__init__(message)
        self.existing_id = existing_id
        self.archived = archived


class ArchivedTerm(Exception):
    pass


def _load_json(raw: str | None) -> dict[str, Any]:
    try:
        value = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _local_date(timestamp: float) -> str:
    return datetime.fromtimestamp(timestamp).strftime("%Y-%m-%d")


def normalize_term(raw: str) -> tuple[str, str]:
    """Return (display, normalized key) or raise ValueError with a Chinese message."""
    if not isinstance(raw, str):
        raise ValueError("搜索词格式不正确")
    display = re.sub(r"\s+", " ", raw).strip()
    if not display:
        raise ValueError("搜索词为空")
    if any(ord(ch) < 32 or 127 <= ord(ch) < 160 for ch in display):
        raise ValueError("搜索词不能包含控制字符")
    if len(display) > MAX_TERM_LEN:
        raise ValueError(f"搜索词不能超过 {MAX_TERM_LEN} 个字符")
    norm = unicodedata.normalize("NFKC", display).casefold()
    norm = re.sub(r"\s+", " ", norm).strip()
    return display, norm


def extract_paste_entries(text: str, split_mode: str) -> list[tuple[int, str]]:
    if split_mode not in (SPLIT_MODE_LINE, SPLIT_MODE_DELIMS):
        raise ValueError("不支持的拆分方式")
    if len(text.encode("utf-8")) > MAX_PASTE_BYTES:
        raise ValueError("粘贴内容过大（上限 200 KB）")
    cleaned = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    entries: list[tuple[int, str]] = []
    for line_no, line in enumerate(cleaned.split("\n"), start=1):
        parts = _DELIM_RE.split(line) if split_mode == SPLIT_MODE_DELIMS else [line]
        for part in parts:
            item = part.strip()
            if not item:
                continue
            entries.append((line_no, item))
            if len(entries) > MAX_PASTE_ENTRIES:
                raise ValueError(f"单次粘贴不能超过 {MAX_PASTE_ENTRIES} 行")
    return entries


class SearchTermStore:
    def __init__(self, db_path: Path = DB_PATH) -> None:
        self._path = db_path
        self._lock = threading.RLock()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._init_db()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    def _init_db(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("PRAGMA journal_mode = WAL")
                conn.executescript(SCHEMA)
                conn.commit()
            finally:
                conn.close()

    @staticmethod
    def _clean_note(note: str) -> str:
        if not isinstance(note, str):
            raise ValueError("备注格式不正确")
        text = note.strip()
        if len(text) > MAX_NOTE_LEN:
            raise ValueError(f"备注不能超过 {MAX_NOTE_LEN} 个字符")
        return text

    def _build_terms(
        self, conn: sqlite3.Connection, rows: list[sqlite3.Row]
    ) -> list[dict[str, Any]]:
        term_ids = [row["id"] for row in rows]
        sources_by_term: dict[str, list[sqlite3.Row]] = {tid: [] for tid in term_ids}
        if term_ids:
            placeholders = ",".join("?" * len(term_ids))
            source_rows = conn.execute(
                "SELECT ts.id, ts.term_id, ts.batch_id, ts.kind, ts.detail, ts.created_at, "
                "sb.label AS batch_label, sb.meta AS batch_meta "
                "FROM term_sources ts LEFT JOIN source_batches sb ON sb.id = ts.batch_id "
                f"WHERE ts.term_id IN ({placeholders}) ORDER BY ts.created_at ASC, ts.id ASC",
                term_ids,
            ).fetchall()
            for source in source_rows:
                sources_by_term[source["term_id"]].append(source)

        result: list[dict[str, Any]] = []
        for row in rows:
            items: list[dict[str, Any]] = []
            kinds: list[str] = []
            analysis: dict[str, Any] | None = None
            for source in sources_by_term[row["id"]]:
                kind = source["kind"]
                detail = _load_json(source["detail"])
                batch_label = source["batch_label"] or ""
                items.append(
                    {
                        "kind": kind,
                        "created_at": source["created_at"],
                        "batch_id": source["batch_id"],
                        "batch_label": batch_label,
                        "detail": detail,
                    }
                )
                if kind not in kinds and kind in SOURCE_ORDER:
                    kinds.append(kind)
                if kind == "analysis":
                    meta = _load_json(source["batch_meta"])
                    analysis = {
                        "batch_id": source["batch_id"],
                        "batch_label": batch_label,
                        "count": detail.get("count"),
                        "doc_freq": detail.get("doc_freq"),
                        "coverage": detail.get("coverage"),
                        "heat": detail.get("heat"),
                        "generated_at": detail.get("generated_at")
                        or meta.get("generated_at"),
                    }
            result.append(
                {
                    "id": row["id"],
                    "term": row["term"],
                    "norm_term": row["norm_term"],
                    "note": row["note"],
                    "sources": [kind for kind in SOURCE_ORDER if kind in kinds],
                    "source_items": items,
                    "use_count": row["use_count"],
                    "last_used_at": row["last_used_at"],
                    "created_at": row["created_at"],
                    "updated_at": row["updated_at"],
                    "archived_at": row["archived_at"],
                    "analysis": analysis,
                }
            )
        return result

    def _summary(self, terms: list[dict[str, Any]]) -> dict[str, Any]:
        active = [term for term in terms if term["archived_at"] is None]
        return {
            "total": len(active),
            "by_source": {
                kind: sum(1 for term in active if kind in term["sources"])
                for kind in SOURCE_ORDER
            },
            "multi_source": sum(1 for term in active if len(term["sources"]) > 1),
        }

    def list_terms(
        self,
        q: str | None = None,
        source: str | None = None,
        sort: str = "use_count",
        include_archived: bool = False,
    ) -> dict[str, Any]:
        if source not in (None, "", *SOURCE_ORDER):
            raise ValueError("来源筛选参数无效")
        if sort not in ("use_count", "recent_used", "name"):
            raise ValueError("排序参数无效")
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT * FROM terms").fetchall()
                terms = self._build_terms(conn, rows)
            finally:
                conn.close()

        summary = self._summary(terms)
        filtered = terms if include_archived else [t for t in terms if t["archived_at"] is None]
        if source:
            filtered = [t for t in filtered if source in t["sources"]]
        query = (q or "").strip().casefold()
        if query:
            filtered = [
                t
                for t in filtered
                if query in t["term"].casefold() or query in t["note"].casefold()
            ]

        if sort == "name":
            filtered.sort(key=lambda t: (t["term"].casefold(), -t["use_count"]))
        elif sort == "recent_used":
            filtered.sort(
                key=lambda t: (
                    t["last_used_at"] is None,
                    -(t["last_used_at"] or 0),
                    -t["use_count"],
                    t["term"].casefold(),
                )
            )
        else:
            filtered.sort(
                key=lambda t: (
                    -t["use_count"],
                    -(t["last_used_at"] or 0),
                    t["term"].casefold(),
                )
            )
        return {"terms": filtered, "summary": summary}

    def _single_term(self, conn: sqlite3.Connection, term_id: str) -> dict[str, Any]:
        row = conn.execute("SELECT * FROM terms WHERE id = ?", (term_id,)).fetchone()
        if row is None:
            raise KeyError(term_id)
        return self._build_terms(conn, [row])[0]

    def create_manual(self, term: str, note: str = "") -> dict[str, Any]:
        display, norm = normalize_term(term)
        clean_note = self._clean_note(note)
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    existing = conn.execute(
                        "SELECT id, archived_at FROM terms WHERE norm_term = ?",
                        (norm,),
                    ).fetchone()
                    if existing:
                        archived = existing["archived_at"] is not None
                        message = (
                            f"该搜索词已归档：{display}"
                            if archived
                            else f"已存在同名搜索词「{display}」"
                        )
                        raise DuplicateTerm(existing["id"], message, archived)
                    term_id = uuid.uuid4().hex[:12]
                    conn.execute(
                        "INSERT INTO terms (id, term, norm_term, note, use_count, "
                        "last_used_at, created_at, updated_at, archived_at) "
                        "VALUES (?, ?, ?, ?, 0, NULL, ?, ?, NULL)",
                        (term_id, display, norm, clean_note, now, now),
                    )
                    conn.execute(
                        "INSERT INTO term_sources (term_id, batch_id, kind, detail, created_at) "
                        "VALUES (?, NULL, 'manual', '{}', ?)",
                        (term_id, now),
                    )
                return self._single_term(conn, term_id)
            finally:
                conn.close()

    def update(
        self,
        term_id: str,
        term: str | None = None,
        note: str | None = None,
    ) -> dict[str, Any]:
        if term is None and note is None:
            raise ValueError("没有需要修改的内容")
        display = norm = None
        if term is not None:
            display, norm = normalize_term(term)
        clean_note = self._clean_note(note) if note is not None else None
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT * FROM terms WHERE id = ?", (term_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(term_id)
                    if row["archived_at"] is not None:
                        raise ArchivedTerm("已归档的搜索词不能编辑")
                    if norm is not None:
                        duplicate = conn.execute(
                            "SELECT id, archived_at FROM terms WHERE norm_term = ? AND id != ?",
                            (norm, term_id),
                        ).fetchone()
                        if duplicate:
                            raise DuplicateTerm(
                                duplicate["id"],
                                f"已存在同名搜索词「{display}」",
                                duplicate["archived_at"] is not None,
                            )
                    new_term = display if display is not None else row["term"]
                    new_norm = norm if norm is not None else row["norm_term"]
                    new_note = clean_note if clean_note is not None else row["note"]
                    conn.execute(
                        "UPDATE terms SET term = ?, norm_term = ?, note = ?, updated_at = ? "
                        "WHERE id = ?",
                        (new_term, new_norm, new_note, now, term_id),
                    )
                return self._single_term(conn, term_id)
            finally:
                conn.close()

    def archive(self, term_id: str) -> dict[str, bool]:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT archived_at FROM terms WHERE id = ?", (term_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(term_id)
                    if row["archived_at"] is None:
                        conn.execute(
                            "UPDATE terms SET archived_at = ?, updated_at = ? WHERE id = ?",
                            (now, now, term_id),
                        )
                return {"ok": True}
            finally:
                conn.close()

    def delete(self, term_id: str) -> dict[str, bool]:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT id FROM terms WHERE id = ?", (term_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(term_id)
                    conn.execute("DELETE FROM terms WHERE id = ?", (term_id,))
                    # Remove source batches that no longer reference any term.
                    conn.execute(
                        "DELETE FROM source_batches WHERE id NOT IN "
                        "(SELECT DISTINCT batch_id FROM term_sources WHERE batch_id IS NOT NULL)"
                    )
                return {"ok": True}
            finally:
                conn.close()

    def clear_usage(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT COUNT(*), COALESCE(SUM(count), 0) FROM usage_daily"
                    ).fetchone()
                    reset_terms = conn.execute(
                        "SELECT COUNT(*) FROM terms "
                        "WHERE use_count > 0 OR last_used_at IS NOT NULL"
                    ).fetchone()[0]
                    conn.execute("DELETE FROM usage_daily")
                    conn.execute(
                        "UPDATE terms SET use_count = 0, last_used_at = NULL"
                    )
                return {
                    "ok": True,
                    "usage_rows": row[0],
                    "total_count": row[1],
                    "reset_terms": reset_terms,
                }
            finally:
                conn.close()

    def restore(self, term_id: str) -> dict[str, Any]:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT archived_at FROM terms WHERE id = ?", (term_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(term_id)
                    if row["archived_at"] is not None:
                        conn.execute(
                            "UPDATE terms SET archived_at = NULL, updated_at = ? WHERE id = ?",
                            (now, term_id),
                        )
                return self._single_term(conn, term_id)
            finally:
                conn.close()

    def record_use(self, term_id: str, delta: int = 1) -> dict[str, Any]:
        if delta != 1:
            raise ValueError("暂不支持撤销操作")
        now = time.time()
        today = _local_date(now)
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT archived_at FROM terms WHERE id = ?", (term_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(term_id)
                    if row["archived_at"] is not None:
                        raise ArchivedTerm("已归档的搜索词不能记录使用")
                    conn.execute(
                        "INSERT INTO usage_daily (term_id, date, count) VALUES (?, ?, 1) "
                        "ON CONFLICT(term_id, date) DO UPDATE SET count = count + 1",
                        (term_id, today),
                    )
                    conn.execute(
                        "UPDATE terms SET use_count = use_count + 1, last_used_at = ? "
                        "WHERE id = ?",
                        (now, term_id),
                    )
                    day_row = conn.execute(
                        "SELECT count FROM usage_daily WHERE term_id = ? AND date = ?",
                        (term_id, today),
                    ).fetchone()
                return {
                    "date": today,
                    "today_count": day_row["count"],
                    "term": self._single_term(conn, term_id),
                }
            finally:
                conn.close()

    def preview_paste(
        self, text: str, split_mode: str = SPLIT_MODE_LINE
    ) -> dict[str, Any]:
        entries = extract_paste_entries(text, split_mode)
        with self._lock:
            conn = self._connect()
            try:
                lookup = {
                    row["norm_term"]: (row["id"], row["archived_at"] is not None)
                    for row in conn.execute(
                        "SELECT id, norm_term, archived_at FROM terms"
                    ).fetchall()
                }
            finally:
                conn.close()

        items: list[dict[str, Any]] = []
        seen: set[str] = set()
        counts = {"new": 0, "existing": 0, "duplicate": 0, "archived": 0, "invalid": 0}
        for line_no, raw in entries:
            try:
                display, norm = normalize_term(raw)
            except ValueError as exc:
                items.append(
                    {
                        "line_no": line_no,
                        "term": raw[: MAX_TERM_LEN + 10],
                        "norm_term": "",
                        "status": "invalid",
                        "existing_id": None,
                        "reason": str(exc),
                    }
                )
                counts["invalid"] += 1
                continue
            if norm in seen:
                items.append(
                    {
                        "line_no": line_no,
                        "term": display,
                        "norm_term": norm,
                        "status": "duplicate",
                        "existing_id": None,
                        "reason": "本次粘贴中重复出现",
                    }
                )
                counts["duplicate"] += 1
                continue
            seen.add(norm)
            hit = lookup.get(norm)
            if hit is None:
                status, existing_id, reason = "new", None, None
            elif hit[1]:
                status, existing_id, reason = "archived", hit[0], "该词已归档，导入时跳过"
            else:
                status, existing_id, reason = "existing", hit[0], "已存在，导入时过滤"
            items.append(
                {
                    "line_no": line_no,
                    "term": display,
                    "norm_term": norm,
                    "status": status,
                    "existing_id": existing_id,
                    "reason": reason,
                }
            )
            counts[status] += 1
        summary = {
            "lines": len(items),
            "valid": len(items) - counts["invalid"],
            **counts,
        }
        return {"items": items, "summary": summary}

    def commit_paste(
        self,
        text: str,
        split_mode: str = SPLIT_MODE_LINE,
        batch_note: str = "",
        selected: list[str] | None = None,
    ) -> dict[str, Any]:
        label_note = (batch_note or "").strip() if isinstance(batch_note, str) else ""
        if len(label_note) > MAX_BATCH_NOTE_LEN:
            raise ValueError(f"来源备注不能超过 {MAX_BATCH_NOTE_LEN} 个字符")
        preview = self.preview_paste(text, split_mode)
        selected_set = set(selected) if selected is not None else None
        # 已存在 / 已归档 / 重复 / 无效的词一律过滤，只导入新词
        candidates = [
            item
            for item in preview["items"]
            if item["status"] == "new"
            and (selected_set is None or item["norm_term"] in selected_set)
        ]
        if not candidates:
            raise ValueError("没有可导入的新搜索词（已存在的词会自动过滤）")

        now = time.time()
        label = label_note or f"粘贴 {datetime.fromtimestamp(now).strftime('%Y-%m-%d %H:%M')}"
        batch_id = uuid.uuid4().hex[:12]
        created = 0
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    conn.execute(
                        "INSERT INTO source_batches (id, kind, label, raw_text, meta, "
                        "item_count, created_at) VALUES (?, 'paste', ?, ?, ?, 0, ?)",
                        (
                            batch_id,
                            label,
                            text,
                            json.dumps({"split_mode": split_mode}, ensure_ascii=False),
                            now,
                        ),
                    )
                    for item in candidates:
                        existing = conn.execute(
                            "SELECT id, archived_at FROM terms WHERE norm_term = ?",
                            (item["norm_term"],),
                        ).fetchone()
                        if existing is not None:
                            continue
                        term_id = uuid.uuid4().hex[:12]
                        detail = json.dumps(
                            {"line_no": item["line_no"], "raw": item["term"]},
                            ensure_ascii=False,
                        )
                        conn.execute(
                            "INSERT INTO terms (id, term, norm_term, note, use_count, "
                            "last_used_at, created_at, updated_at, archived_at) "
                            "VALUES (?, ?, ?, '', 0, NULL, ?, ?, NULL)",
                            (term_id, item["term"], item["norm_term"], now, now),
                        )
                        conn.execute(
                            "INSERT INTO term_sources (term_id, batch_id, kind, detail, created_at) "
                            "VALUES (?, ?, 'paste', ?, ?)",
                            (term_id, batch_id, detail, now),
                        )
                        created += 1
                    if created == 0:
                        raise ValueError("没有可导入的新搜索词（已存在的词会自动过滤）")
                    conn.execute(
                        "UPDATE source_batches SET item_count = ? WHERE id = ?",
                        (created, batch_id),
                    )
                skipped = max(len(preview["items"]) - created, 0)
                return {
                    "batch_id": batch_id,
                    "created": created,
                    "skipped": skipped,
                }
            finally:
                conn.close()

    def record_backup(self) -> float:
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    conn.execute(
                        "INSERT INTO app_meta (key, value) VALUES (?, ?) "
                        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                        (BACKUP_META_KEY, str(now)),
                    )
            finally:
                conn.close()
        return now

    def backup_status(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT value FROM app_meta WHERE key = ?",
                    (BACKUP_META_KEY,),
                ).fetchone()
            finally:
                conn.close()
        last_backup_at: float | None = None
        if row is not None:
            try:
                last_backup_at = float(row["value"])
            except (TypeError, ValueError):
                last_backup_at = None
        due = (
            last_backup_at is None
            or time.time() - last_backup_at >= BACKUP_INTERVAL_DAYS * 86400
        )
        return {
            "last_backup_at": last_backup_at,
            "interval_days": BACKUP_INTERVAL_DAYS,
            "due": due,
        }

    def export_payload(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT * FROM terms").fetchall()
                usage_rows = conn.execute(
                    "SELECT term_id, date, count FROM usage_daily "
                    "ORDER BY term_id, date"
                ).fetchall()
            finally:
                conn.close()

        usage_by_term: dict[str, list[dict[str, Any]]] = {}
        for row in usage_rows:
            usage_by_term.setdefault(row["term_id"], []).append(
                {"date": row["date"], "count": row["count"]}
            )

        terms: list[dict[str, Any]] = []
        for row in sorted(rows, key=lambda r: (r["created_at"], r["term"])):
            terms.append(
                {
                    "term": row["term"],
                    "note": row["note"],
                    "use_count": row["use_count"],
                    "last_used_at": row["last_used_at"],
                    "created_at": row["created_at"],
                    "updated_at": row["updated_at"],
                    "archived_at": row["archived_at"],
                    "usage": usage_by_term.get(row["id"], []),
                }
            )
        return {
            "version": 1,
            "exported_at": time.time(),
            "terms": terms,
        }

    def stats(self, days: int = 182) -> dict[str, Any]:
        if days < 7 or days > 366:
            raise ValueError("统计天数需在 7~366 之间")
        today = date.today()
        from_day = today - timedelta(days=days - 1)
        from_str = from_day.isoformat()
        to_str = today.isoformat()
        last7_start = (today - timedelta(days=6)).isoformat()

        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT * FROM terms").fetchall()
                terms = self._build_terms(conn, rows)
                usage_rows = conn.execute(
                    "SELECT term_id, date, count FROM usage_daily "
                    "WHERE date >= ? AND date <= ?",
                    (from_str, to_str),
                ).fetchall()
            finally:
                conn.close()

        active = [term for term in terms if term["archived_at"] is None]
        term_by_id = {term["id"]: term for term in active}

        daily_map: dict[str, list[dict[str, Any]]] = {}
        range_total = 0
        today_total = 0
        last7_total = 0
        for usage in usage_rows:
            count = usage["count"]
            term = term_by_id.get(usage["term_id"])
            if count <= 0 or term is None:
                continue
            date_str = usage["date"]
            daily_map.setdefault(date_str, []).append(
                {
                    "id": term["id"],
                    "term": term["term"],
                    "count": count,
                    "sources": term["sources"],
                }
            )
            range_total += count
            if date_str == to_str:
                today_total += count
            if date_str >= last7_start:
                last7_total += count

        daily: list[dict[str, Any]] = []
        active_days = 0
        longest_streak = 0
        current_streak = 0
        cursor = from_day
        while cursor <= today:
            date_str = cursor.isoformat()
            entries = daily_map.get(date_str, [])
            entries.sort(key=lambda item: (-item["count"], item["term"].casefold()))
            total = sum(item["count"] for item in entries)
            if total > 0:
                active_days += 1
                current_streak += 1
                longest_streak = max(longest_streak, current_streak)
            else:
                current_streak = 0
            daily.append({"date": date_str, "count": total, "terms": entries})
            cursor += timedelta(days=1)

        top_term: dict[str, Any] | None = None
        used_terms = [term for term in active if term["use_count"] > 0]
        if used_terms:
            top = max(
                used_terms,
                key=lambda term: (term["use_count"], term["last_used_at"] or 0),
            )
            top_term = {
                "id": top["id"],
                "term": top["term"],
                "use_count": top["use_count"],
            }

        ranking = sorted(
            used_terms,
            key=lambda term: (
                -term["use_count"],
                -(term["last_used_at"] or 0),
                term["term"].casefold(),
            ),
        )
        ranking_out = [
            {
                "id": term["id"],
                "term": term["term"],
                "sources": term["sources"],
                "use_count": term["use_count"],
                "last_used_at": term["last_used_at"],
                "analysis": term["analysis"],
            }
            for term in ranking
        ]
        summary = self._summary(terms)
        summary.update(
            {
                "today_total": today_total,
                "last7_total": last7_total,
                "range_total": range_total,
                "active_days": active_days,
                "longest_streak": longest_streak,
                "top_term": top_term,
            }
        )
        return {
            "range": {"from": from_str, "to": to_str, "days": days},
            "summary": summary,
            "daily": daily,
            "ranking": ranking_out,
        }


search_term_store = SearchTermStore()


# --- Todo list -------------------------------------------------------------

def normalize_todo_title(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("待办标题格式不正确")
    title = re.sub(r"\s+", " ", raw).strip()
    if not title:
        raise ValueError("待办标题不能为空")
    if any(ord(ch) < 32 or 127 <= ord(ch) < 160 for ch in title):
        raise ValueError("待办标题不能包含控制字符")
    if len(title) > MAX_TODO_TITLE_LEN:
        raise ValueError(f"待办标题不能超过 {MAX_TODO_TITLE_LEN} 个字符")
    return title


def clean_todo_note(raw: str) -> str:
    if not isinstance(raw, str):
        raise ValueError("待办备注格式不正确")
    note = raw.strip()
    if len(note) > MAX_TODO_NOTE_LEN:
        raise ValueError(f"待办备注不能超过 {MAX_TODO_NOTE_LEN} 个字符")
    return note


def normalize_due_date(raw: str | None) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise ValueError("截止日期格式不正确")
    text = raw.strip()
    if text == "":
        return None
    if not _DATE_RE.match(text):
        raise ValueError("截止日期格式应类似 2026-12-31")
    try:
        return date.fromisoformat(text).isoformat()
    except ValueError:
        raise ValueError("截止日期不是有效日期") from None


class TodoStore:
    def __init__(self, db_path: Path = DB_PATH) -> None:
        self._path = db_path
        self._lock = threading.RLock()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(SCHEMA)
                conn.commit()
            finally:
                conn.close()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self._path, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        return conn

    @staticmethod
    def _row_to_todo(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "title": row["title"],
            "note": row["note"],
            "due_date": row["due_date"],
            "done": bool(row["done"]),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "completed_at": row["completed_at"],
        }

    @staticmethod
    def _sort_key(todo: dict[str, Any]) -> tuple[Any, ...]:
        if todo["done"]:
            return (1, 0, -(todo["completed_at"] or todo["updated_at"]), -todo["created_at"])
        due = todo["due_date"]
        return (0, 0 if due else 1, due or "", -todo["created_at"])

    def _single_todo(self, conn: sqlite3.Connection, todo_id: str) -> dict[str, Any]:
        row = conn.execute("SELECT * FROM todos WHERE id = ?", (todo_id,)).fetchone()
        if row is None:
            raise KeyError(todo_id)
        return self._row_to_todo(row)

    def list_todos(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                rows = conn.execute("SELECT * FROM todos").fetchall()
            finally:
                conn.close()
        todos = [self._row_to_todo(row) for row in rows]
        todos.sort(key=self._sort_key)
        return {
            "todos": todos,
            "summary": {
                "total": len(todos),
                "active": sum(1 for todo in todos if not todo["done"]),
                "done": sum(1 for todo in todos if todo["done"]),
            },
        }

    def create_todo(
        self,
        title: str,
        note: str = "",
        due_date: str | None = None,
    ) -> dict[str, Any]:
        clean_title = normalize_todo_title(title)
        clean_note = clean_todo_note(note)
        clean_due = normalize_due_date(due_date)
        now = time.time()
        todo_id = uuid.uuid4().hex[:12]
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    conn.execute(
                        "INSERT INTO todos (id, title, note, due_date, done, "
                        "created_at, updated_at, completed_at) "
                        "VALUES (?, ?, ?, ?, 0, ?, ?, NULL)",
                        (todo_id, clean_title, clean_note, clean_due, now, now),
                    )
                return self._single_todo(conn, todo_id)
            finally:
                conn.close()

    def update_todo(
        self,
        todo_id: str,
        title: str | None = None,
        note: str | None = None,
        due_date: str | None | _Unset = UNSET,
        done: bool | None = None,
    ) -> dict[str, Any]:
        if title is None and note is None and isinstance(due_date, _Unset) and done is None:
            raise ValueError("没有需要修改的内容")
        clean_title = normalize_todo_title(title) if title is not None else None
        clean_note = clean_todo_note(note) if note is not None else None
        clean_due = None if isinstance(due_date, _Unset) else normalize_due_date(due_date)
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT * FROM todos WHERE id = ?", (todo_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(todo_id)
                    new_title = clean_title if clean_title is not None else row["title"]
                    new_note = clean_note if clean_note is not None else row["note"]
                    new_due = row["due_date"] if isinstance(due_date, _Unset) else clean_due
                    was_done = bool(row["done"])
                    if done is None:
                        new_done = row["done"]
                        completed_at = row["completed_at"]
                    elif done:
                        new_done = 1
                        completed_at = row["completed_at"] if was_done else now
                    else:
                        new_done = 0
                        completed_at = None
                    conn.execute(
                        "UPDATE todos SET title = ?, note = ?, due_date = ?, done = ?, "
                        "updated_at = ?, completed_at = ? WHERE id = ?",
                        (new_title, new_note, new_due, new_done, now, completed_at, todo_id),
                    )
                return self._single_todo(conn, todo_id)
            finally:
                conn.close()

    def delete_todo(self, todo_id: str) -> dict[str, bool]:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT id FROM todos WHERE id = ?", (todo_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(todo_id)
                    conn.execute("DELETE FROM todos WHERE id = ?", (todo_id,))
                return {"ok": True}
            finally:
                conn.close()

    def clear_completed(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    cursor = conn.execute("DELETE FROM todos WHERE done = 1")
                return {"ok": True, "deleted": cursor.rowcount}
            finally:
                conn.close()


todo_store = TodoStore()

# --- HTTP API --------------------------------------------------------------

router = APIRouter(prefix="/api/search-terms", tags=["search-terms"])


class TermPayload(BaseModel):
    term: str
    note: str = ""


class TermUpdatePayload(BaseModel):
    term: str | None = None
    note: str | None = None


class UsePayload(BaseModel):
    delta: int = 1


class PastePreviewPayload(BaseModel):
    text: str
    split_mode: str = SPLIT_MODE_LINE


class PasteCommitPayload(BaseModel):
    text: str
    split_mode: str = SPLIT_MODE_LINE
    batch_note: str = ""
    selected: list[str] | None = None


class TodoPayload(BaseModel):
    title: str
    note: str = ""
    due_date: str | None = None


class TodoUpdatePayload(BaseModel):
    title: str | None = None
    note: str | None = None
    due_date: str | None = None
    done: bool | None = None


def _http_error(exc: Exception, not_found: str = "搜索词不存在") -> HTTPException:
    if isinstance(exc, DuplicateTerm):
        return HTTPException(
            status_code=409,
            detail={
                "message": str(exc),
                "existing_id": exc.existing_id,
                "archived": exc.archived,
            },
        )
    if isinstance(exc, ArchivedTerm):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail=not_found)
    return HTTPException(status_code=400, detail=str(exc))


@router.get("")
def list_search_terms(
    q: str | None = None,
    source: str | None = None,
    sort: str = "use_count",
    include_archived: bool = False,
) -> dict[str, Any]:
    try:
        return search_term_store.list_terms(
            q=q, source=source, sort=sort, include_archived=include_archived
        )
    except ValueError as exc:
        raise _http_error(exc)


@router.post("", status_code=201)
def create_search_term(payload: TermPayload) -> dict[str, Any]:
    try:
        return search_term_store.create_manual(payload.term, payload.note)
    except (ValueError, DuplicateTerm) as exc:
        raise _http_error(exc)


@router.post("/paste/preview")
def preview_search_terms_paste(payload: PastePreviewPayload) -> dict[str, Any]:
    try:
        return search_term_store.preview_paste(payload.text, payload.split_mode)
    except ValueError as exc:
        raise _http_error(exc)


@router.post("/paste")
def commit_search_terms_paste(payload: PasteCommitPayload) -> dict[str, Any]:
    try:
        return search_term_store.commit_paste(
            payload.text,
            payload.split_mode,
            payload.batch_note,
            payload.selected,
        )
    except (ValueError, DuplicateTerm, ArchivedTerm) as exc:
        raise _http_error(exc)


@router.get("/stats")
def search_term_stats(days: int = Query(default=182, ge=1, le=366)) -> dict[str, Any]:
    try:
        return search_term_store.stats(days)
    except ValueError as exc:
        raise _http_error(exc)


@router.get("/export/status")
def search_terms_backup_status() -> dict[str, Any]:
    return search_term_store.backup_status()


@router.get("/export")
def export_search_terms() -> Response:
    payload = search_term_store.export_payload()
    search_term_store.record_backup()
    filename = time.strftime("search-terms-backup-%Y%m%d-%H%M.json")
    return Response(
        content=json.dumps(payload, ensure_ascii=False, indent=2),
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/usage/clear")
def clear_search_term_usage() -> dict[str, Any]:
    return search_term_store.clear_usage()


@router.get("/todos")
def list_todos() -> dict[str, Any]:
    return todo_store.list_todos()


@router.post("/todos", status_code=201)
def create_todo(payload: TodoPayload) -> dict[str, Any]:
    try:
        return todo_store.create_todo(payload.title, payload.note, payload.due_date)
    except ValueError as exc:
        raise _http_error(exc)


@router.post("/todos/clear-completed")
def clear_completed_todos() -> dict[str, Any]:
    return todo_store.clear_completed()


@router.patch("/todos/{todo_id}")
def update_todo(todo_id: str, payload: TodoUpdatePayload) -> dict[str, Any]:
    due_date: str | None | _Unset = (
        payload.due_date
        if "due_date" in payload.model_fields_set
        else UNSET
    )
    try:
        return todo_store.update_todo(
            todo_id,
            title=payload.title,
            note=payload.note,
            due_date=due_date,
            done=payload.done,
        )
    except (ValueError, KeyError) as exc:
        raise _http_error(exc, not_found="待办不存在")


@router.delete("/todos/{todo_id}")
def delete_todo(todo_id: str) -> dict[str, Any]:
    try:
        return todo_store.delete_todo(todo_id)
    except KeyError as exc:
        raise _http_error(exc, not_found="待办不存在")


@router.patch("/{term_id}")
def update_search_term(term_id: str, payload: TermUpdatePayload) -> dict[str, Any]:
    try:
        return search_term_store.update(term_id, payload.term, payload.note)
    except (ValueError, DuplicateTerm, ArchivedTerm, KeyError) as exc:
        raise _http_error(exc)


@router.delete("/{term_id}")
def archive_search_term(term_id: str, purge: bool = False) -> dict[str, bool]:
    try:
        if purge:
            return search_term_store.delete(term_id)
        return search_term_store.archive(term_id)
    except (ValueError, KeyError) as exc:
        raise _http_error(exc)


@router.post("/{term_id}/restore")
def restore_search_term(term_id: str) -> dict[str, Any]:
    try:
        return search_term_store.restore(term_id)
    except (ValueError, KeyError) as exc:
        raise _http_error(exc)


@router.post("/{term_id}/use")
def use_search_term(term_id: str, payload: UsePayload | None = None) -> dict[str, Any]:
    delta = payload.delta if payload is not None else 1
    try:
        return search_term_store.record_use(term_id, delta)
    except (ValueError, ArchivedTerm, KeyError) as exc:
        raise _http_error(exc)
