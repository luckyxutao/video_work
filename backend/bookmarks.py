"""URL manager: SQLite-backed bookmarks with categories, notes, previews and icons."""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
import uuid
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, File, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel, Field

from paths import DATA_DIR, FAVICONS_DIR, PREVIEWS_DIR

DB_PATH = DATA_DIR / "bookmarks.db"
DEFAULT_CATEGORIES = ["日常工具", "开发文档", "影音资源", "查询/数据", "临时待看"]

MAX_URL = 4096
MAX_TITLE = 300
MAX_NOTES = 5000
MAX_CATEGORY_NAME = 30
MAX_IMPORT_BYTES = 2 * 1024 * 1024
MAX_IMPORT_ITEMS = 5000
MAX_PREVIEW_BYTES = 5 * 1024 * 1024
MAX_FAVICON_BYTES = 512 * 1024
MAX_HTML_BYTES = 256 * 1024
FAVICON_MISS_TTL = 24 * 60 * 60

_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS bookmarks (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  normalized_url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  icon_url TEXT,
  preview_file TEXT,
  preview_updated_at REAL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bookmarks_category ON bookmarks(category_id);
CREATE INDEX IF NOT EXISTS idx_bookmarks_pinned ON bookmarks(pinned, updated_at);
"""


class DuplicateBookmark(Exception):
    def __init__(self, bookmark: dict[str, Any], category: str | None) -> None:
        self.bookmark = bookmark
        self.category = category
        label = f"「{category}」" if category else "未分类"
        super().__init__(f"该网址已存在（在{label}分类下）")


# --- URL helpers -----------------------------------------------------------


def normalize_url(raw: str) -> tuple[str, str]:
    """Return (display_url, comparison_key); raise ValueError on bad input."""
    text = (raw or "").strip()
    if not text:
        raise ValueError("请填写网址")
    if len(text) > MAX_URL:
        raise ValueError("网址过长")
    if not _SCHEME_RE.match(text):
        text = "https://" + text
    try:
        parts = urlsplit(text)
    except ValueError:
        raise ValueError("请输入有效的网址")
    scheme = parts.scheme.lower()
    netloc = parts.netloc
    if scheme not in ("http", "https") or not netloc or not parts.hostname:
        raise ValueError("请输入有效的 http(s) 网址")
    path = parts.path or "/"
    while len(path) > 1 and path.endswith("/"):
        path = path[:-1]
    key = urlunsplit((scheme, netloc.lower(), path, parts.query, ""))
    display = urlunsplit(
        (scheme, netloc, "" if path == "/" else path, parts.query, "")
    )
    return display, key


def _clean_title(value: Any) -> str:
    return str(value or "").strip()[:MAX_TITLE]


def _clean_notes(value: Any) -> str:
    return str(value or "").replace("\r\n", "\n").replace("\r", "\n").strip()[:MAX_NOTES]


def _clean_category_name(value: Any) -> str:
    name = " ".join(str(value or "").split())
    if not name:
        raise ValueError("分类名称不能为空")
    if len(name) > MAX_CATEGORY_NAME:
        raise ValueError(f"分类名称不能超过 {MAX_CATEGORY_NAME} 个字符")
    return name


def _sniff_image(data: bytes) -> tuple[str, str] | None:
    """Return (ext, mime) from magic bytes so uploads can't spoof types."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png", "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg", "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif", "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp", "image/webp"
    if data.startswith(b"\x00\x00\x01\x00"):
        return "ico", "image/x-icon"
    return None


def _decode_html(raw: bytes, content_type: str) -> str:
    charset = ""
    lowered = content_type.lower()
    if "charset=" in lowered:
        charset = (
            lowered.split("charset=", 1)[1].split(";", 1)[0].strip().strip("\"'")
        )
    if not charset:
        match = re.search(
            rb"<meta[^>]+charset=[\"']?\s*([\w-]+)", raw[:4096], re.IGNORECASE
        )
        if match:
            charset = match.group(1).decode("ascii", "ignore")
    for encoding in (charset, "utf-8", "gb18030"):
        if not encoding:
            continue
        try:
            return raw.decode(encoding)
        except (LookupError, UnicodeDecodeError):
            continue
    return raw.decode("utf-8", errors="replace")


class _PageParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._in_title = False
        self._title_done = False
        self._title_parts: list[str] = []
        self.icons: list[tuple[str, str]] = []  # (href, rel)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if tag == "title" and not self._title_done:
            self._in_title = True
        elif tag == "link":
            data = {key.lower(): (value or "") for key, value in attrs}
            rel = data.get("rel", "").lower()
            href = data.get("href", "").strip()
            if href and (
                "apple-touch-icon" in rel
                or "icon" in rel.split()
                or "shortcut" in rel.split()
            ):
                self.icons.append((href, rel))

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "title" and self._in_title:
            self._in_title = False
            self._title_done = True

    def handle_data(self, data: str) -> None:
        if self._in_title:
            self._title_parts.append(data)

    @property
    def title(self) -> str:
        return " ".join("".join(self._title_parts).split())[:MAX_TITLE]

    def best_icon(self) -> str | None:
        if not self.icons:
            return None
        for href, rel in self.icons:
            if "apple-touch-icon" in rel:
                return href
        return self.icons[0][0]


def fetch_page_title(url: str) -> dict[str, Any]:
    """Fetch a page's <title> and icon link (best effort, never raises)."""
    headers = {
        "User-Agent": _BROWSER_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    empty = {"title": "", "icon_url": None}
    try:
        with httpx.Client(
            follow_redirects=True,
            timeout=httpx.Timeout(8.0, connect=5.0),
            headers=headers,
        ) as client:
            with client.stream("GET", url) as response:
                response.raise_for_status()
                content_type = response.headers.get("content-type", "")
                if content_type and not any(
                    part in content_type.lower()
                    for part in ("html", "xml", "text/plain")
                ):
                    return empty
                chunks: list[bytes] = []
                total = 0
                for chunk in response.iter_bytes():
                    chunks.append(chunk)
                    total += len(chunk)
                    if total >= MAX_HTML_BYTES:
                        break
                raw = b"".join(chunks)[:MAX_HTML_BYTES]
                final_url = str(response.url)
    except (httpx.HTTPError, OSError, ValueError):
        return empty
    parser = _PageParser()
    try:
        parser.feed(_decode_html(raw, content_type))
    except Exception:  # noqa: BLE001 - malformed HTML should not break adding
        pass
    icon_url = None
    icon_href = parser.best_icon()
    if icon_href:
        resolved = urljoin(final_url, icon_href)
        if resolved.startswith(("http://", "https://")):
            icon_url = resolved
    return {"title": parser.title, "icon_url": icon_url}


def _favicon_candidates(url: str, icon: str | None) -> list[str]:
    try:
        parts = urlsplit(url)
    except ValueError:
        return []
    host = (parts.hostname or "").lower()
    if not host:
        return []
    candidates: list[str] = []
    if icon and icon.startswith(("http://", "https://")):
        candidates.append(icon)
    origin = f"{parts.scheme or 'https'}://{parts.netloc}"
    candidates.append(f"{origin}/favicon.ico")
    candidates.append(f"https://icons.duckduckgo.com/ip3/{host}.ico")
    candidates.append(
        f"https://www.google.com/s2/favicons?domain={host}&sz=64"
    )
    return candidates


def _download_favicon(url: str, icon: str | None) -> tuple[bytes, str, str] | None:
    headers = {"User-Agent": _BROWSER_UA, "Accept": "image/*,*/*;q=0.8"}
    for candidate in _favicon_candidates(url, icon):
        try:
            response = httpx.get(
                candidate,
                follow_redirects=True,
                timeout=httpx.Timeout(3.5, connect=2.5),
                headers=headers,
            )
        except (httpx.HTTPError, OSError, ValueError):
            continue
        if response.status_code != 200:
            continue
        data = response.content
        if not data or len(data) > MAX_FAVICON_BYTES:
            continue
        sniffed = _sniff_image(data)
        if sniffed is None:
            continue
        ext, mime = sniffed
        return data, ext, mime
    return None


# --- SQLite store ----------------------------------------------------------


def _row_to_bookmark(row: sqlite3.Row) -> dict[str, Any]:
    has_preview = bool(row["preview_file"])
    updated = row["preview_updated_at"] or 0
    return {
        "id": row["id"],
        "url": row["url"],
        "title": row["title"],
        "notes": row["notes"],
        "category_id": row["category_id"],
        "category_name": row["category_name"] if "category_name" in row.keys() else None,
        "pinned": bool(row["pinned"]),
        "icon_url": row["icon_url"],
        "has_preview": has_preview,
        "preview_url": (
            f"/api/bookmarks/{row['id']}/preview?v={int(updated * 1000)}"
            if has_preview
            else None
        ),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _row_to_category(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "sort_order": row["sort_order"],
    }


class BookmarkStore:
    def __init__(self, db_path: Path = DB_PATH) -> None:
        self._path = db_path
        self._lock = threading.RLock()
        self._path.parent.mkdir(parents=True, exist_ok=True)
        PREVIEWS_DIR.mkdir(parents=True, exist_ok=True)
        FAVICONS_DIR.mkdir(parents=True, exist_ok=True)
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
                count = conn.execute("SELECT COUNT(*) FROM categories").fetchone()[0]
                if count == 0:
                    conn.executemany(
                        "INSERT OR IGNORE INTO categories(name, sort_order) VALUES (?, ?)",
                        [(name, index) for index, name in enumerate(DEFAULT_CATEGORIES)],
                    )
                conn.execute("PRAGMA user_version = 1")
                conn.commit()
            finally:
                conn.close()

    def _bookmark_row(self, conn: sqlite3.Connection, bookmark_id: str) -> sqlite3.Row | None:
        return conn.execute(
            "SELECT b.*, c.name AS category_name FROM bookmarks b "
            "LEFT JOIN categories c ON c.id = b.category_id WHERE b.id = ?",
            (bookmark_id,),
        ).fetchone()

    def _check_category(self, conn: sqlite3.Connection, category_id: int | None) -> None:
        if category_id is None:
            return
        found = conn.execute(
            "SELECT 1 FROM categories WHERE id = ?", (category_id,)
        ).fetchone()
        if not found:
            raise ValueError("分类不存在")

    def list(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                categories = [
                    _row_to_category(row)
                    for row in conn.execute(
                        "SELECT * FROM categories ORDER BY sort_order, id"
                    ).fetchall()
                ]
                bookmarks = [
                    _row_to_bookmark(row)
                    for row in conn.execute(
                        "SELECT b.*, c.name AS category_name FROM bookmarks b "
                        "LEFT JOIN categories c ON c.id = b.category_id "
                        "ORDER BY b.pinned DESC, b.updated_at DESC"
                    ).fetchall()
                ]
            finally:
                conn.close()
        return {"categories": categories, "bookmarks": bookmarks}

    def create(
        self,
        url: str,
        title: str = "",
        notes: str = "",
        category_id: int | None = None,
        pinned: bool = False,
        icon_url: str | None = None,
    ) -> dict[str, Any]:
        display, key = normalize_url(url)
        now = time.time()
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    self._check_category(conn, category_id)
                    duplicate = conn.execute(
                        "SELECT b.*, c.name AS category_name FROM bookmarks b "
                        "LEFT JOIN categories c ON c.id = b.category_id "
                        "WHERE b.normalized_url = ?",
                        (key,),
                    ).fetchone()
                    if duplicate:
                        raise DuplicateBookmark(
                            _row_to_bookmark(duplicate), duplicate["category_name"]
                        )
                    bookmark_id = uuid.uuid4().hex[:12]
                    conn.execute(
                        "INSERT INTO bookmarks (id, url, normalized_url, title, notes, "
                        "category_id, pinned, icon_url, created_at, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            bookmark_id,
                            display,
                            key,
                            _clean_title(title),
                            _clean_notes(notes),
                            category_id,
                            1 if pinned else 0,
                            icon_url or None,
                            now,
                            now,
                        ),
                    )
                return _row_to_bookmark(self._bookmark_row(conn, bookmark_id))
            finally:
                conn.close()

    def update(
        self,
        bookmark_id: str,
        url: str,
        title: str = "",
        notes: str = "",
        category_id: int | None = None,
        pinned: bool = False,
        icon_url: str | None = None,
    ) -> dict[str, Any]:
        display, key = normalize_url(url)
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = self._bookmark_row(conn, bookmark_id)
                    if row is None:
                        raise KeyError(bookmark_id)
                    self._check_category(conn, category_id)
                    duplicate = conn.execute(
                        "SELECT b.*, c.name AS category_name FROM bookmarks b "
                        "LEFT JOIN categories c ON c.id = b.category_id "
                        "WHERE b.normalized_url = ? AND b.id != ?",
                        (key, bookmark_id),
                    ).fetchone()
                    if duplicate:
                        raise DuplicateBookmark(
                            _row_to_bookmark(duplicate), duplicate["category_name"]
                        )
                    conn.execute(
                        "UPDATE bookmarks SET url = ?, normalized_url = ?, title = ?, "
                        "notes = ?, category_id = ?, pinned = ?, icon_url = ?, "
                        "updated_at = ? WHERE id = ?",
                        (
                            display,
                            key,
                            _clean_title(title),
                            _clean_notes(notes),
                            category_id,
                            1 if pinned else 0,
                            icon_url or None,
                            time.time(),
                            bookmark_id,
                        ),
                    )
                return _row_to_bookmark(self._bookmark_row(conn, bookmark_id))
            finally:
                conn.close()

    def delete(self, bookmark_id: str) -> bool:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = self._bookmark_row(conn, bookmark_id)
                    if row is None:
                        return False
                    conn.execute("DELETE FROM bookmarks WHERE id = ?", (bookmark_id,))
                if row["preview_file"]:
                    self._unlink_preview(row["preview_file"])
                return True
            finally:
                conn.close()

    # --- previews ---

    @staticmethod
    def _unlink_preview(filename: str) -> None:
        try:
            (PREVIEWS_DIR / Path(filename).name).unlink(missing_ok=True)
        except OSError:
            pass

    def set_preview(self, bookmark_id: str, data: bytes) -> dict[str, Any]:
        if not data:
            raise ValueError("图片是空的")
        if len(data) > MAX_PREVIEW_BYTES:
            raise ValueError("图片过大（上限 5 MB）")
        sniffed = _sniff_image(data)
        if sniffed is None or sniffed[0] not in ("png", "jpg", "webp", "gif"):
            raise ValueError("仅支持 PNG、JPG、WebP、GIF 图片")
        ext = sniffed[0]
        filename = f"{bookmark_id}.{ext}"
        target = PREVIEWS_DIR / filename
        tmp = target.with_suffix(f".{ext}.tmp")
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = self._bookmark_row(conn, bookmark_id)
                    if row is None:
                        raise KeyError(bookmark_id)
                    try:
                        PREVIEWS_DIR.mkdir(parents=True, exist_ok=True)
                        tmp.write_bytes(data)
                        os.replace(tmp, target)
                    except OSError as exc:
                        raise ValueError(f"保存预览图失败：{exc}")
                    old = row["preview_file"]
                    conn.execute(
                        "UPDATE bookmarks SET preview_file = ?, preview_updated_at = ? "
                        "WHERE id = ?",
                        (filename, time.time(), bookmark_id),
                    )
                if old and old != filename:
                    self._unlink_preview(old)
                return _row_to_bookmark(self._bookmark_row(conn, bookmark_id))
            finally:
                conn.close()

    def clear_preview(self, bookmark_id: str) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = self._bookmark_row(conn, bookmark_id)
                    if row is None:
                        raise KeyError(bookmark_id)
                    old = row["preview_file"]
                    conn.execute(
                        "UPDATE bookmarks SET preview_file = NULL, "
                        "preview_updated_at = NULL WHERE id = ?",
                        (bookmark_id,),
                    )
                if old:
                    self._unlink_preview(old)
                return _row_to_bookmark(self._bookmark_row(conn, bookmark_id))
            finally:
                conn.close()

    def preview_path(self, bookmark_id: str) -> tuple[Path, str] | None:
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute(
                    "SELECT preview_file FROM bookmarks WHERE id = ?", (bookmark_id,)
                ).fetchone()
            finally:
                conn.close()
        if not row or not row["preview_file"]:
            return None
        path = PREVIEWS_DIR / Path(row["preview_file"]).name
        if not path.is_file():
            return None
        try:
            sniffed = _sniff_image(path.read_bytes()[:64])
        except OSError:
            return None
        mime = sniffed[1] if sniffed else "application/octet-stream"
        return path, mime

    # --- categories ---

    def create_category(self, name: str) -> dict[str, Any]:
        cleaned = _clean_category_name(name)
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    existing = conn.execute(
                        "SELECT id FROM categories WHERE name = ? COLLATE NOCASE",
                        (cleaned,),
                    ).fetchone()
                    if existing:
                        raise DuplicateBookmark({}, None)
                    highest = conn.execute(
                        "SELECT COALESCE(MAX(sort_order), -1) FROM categories"
                    ).fetchone()[0]
                    cursor = conn.execute(
                        "INSERT INTO categories (name, sort_order) VALUES (?, ?)",
                        (cleaned, highest + 1),
                    )
                    category_id = cursor.lastrowid
                row = conn.execute(
                    "SELECT * FROM categories WHERE id = ?", (category_id,)
                ).fetchone()
                return _row_to_category(row)
            finally:
                conn.close()

    def rename_category(self, category_id: int, name: str) -> dict[str, Any]:
        cleaned = _clean_category_name(name)
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT * FROM categories WHERE id = ?", (category_id,)
                    ).fetchone()
                    if row is None:
                        raise KeyError(category_id)
                    clash = conn.execute(
                        "SELECT id FROM categories WHERE name = ? COLLATE NOCASE AND id != ?",
                        (cleaned, category_id),
                    ).fetchone()
                    if clash:
                        raise ValueError("已存在同名分类")
                    conn.execute(
                        "UPDATE categories SET name = ? WHERE id = ?",
                        (cleaned, category_id),
                    )
                row = conn.execute(
                    "SELECT * FROM categories WHERE id = ?", (category_id,)
                ).fetchone()
                return _row_to_category(row)
            finally:
                conn.close()

    def delete_category(self, category_id: int) -> bool:
        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    row = conn.execute(
                        "SELECT * FROM categories WHERE id = ?", (category_id,)
                    ).fetchone()
                    if row is None:
                        return False
                    conn.execute(
                        "UPDATE bookmarks SET category_id = NULL WHERE category_id = ?",
                        (category_id,),
                    )
                    conn.execute("DELETE FROM categories WHERE id = ?", (category_id,))
                return True
            finally:
                conn.close()

    # --- export / import ---

    def export_payload(self) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                categories = [
                    {"name": row["name"], "sort_order": row["sort_order"]}
                    for row in conn.execute(
                        "SELECT * FROM categories ORDER BY sort_order, id"
                    ).fetchall()
                ]
                bookmarks = [
                    {
                        "url": row["url"],
                        "title": row["title"],
                        "notes": row["notes"],
                        "category": row["category_name"],
                        "pinned": bool(row["pinned"]),
                        "created_at": row["created_at"],
                        "updated_at": row["updated_at"],
                    }
                    for row in conn.execute(
                        "SELECT b.*, c.name AS category_name FROM bookmarks b "
                        "LEFT JOIN categories c ON c.id = b.category_id "
                        "ORDER BY b.pinned DESC, b.created_at ASC"
                    ).fetchall()
                ]
            finally:
                conn.close()
        return {
            "version": 1,
            "exported_at": time.time(),
            "categories": categories,
            "bookmarks": bookmarks,
        }

    def import_payload(self, data: Any, mode: str = "merge") -> dict[str, int]:
        if isinstance(data, list):
            items = data
            raw_categories: list[Any] = []
        elif isinstance(data, dict):
            items = data.get("bookmarks")
            raw_categories = data.get("categories") or []
            if items is None:
                items = []
        else:
            raise ValueError("备份文件格式不正确")
        if not isinstance(items, list):
            raise ValueError("备份文件格式不正确")
        if len(items) > MAX_IMPORT_ITEMS:
            raise ValueError(f"单次最多导入 {MAX_IMPORT_ITEMS} 条网址")

        if not isinstance(raw_categories, list):
            raw_categories = []

        added = 0
        skipped = 0
        categories_created = 0
        now = time.time()

        with self._lock:
            conn = self._connect()
            try:
                with conn:
                    if mode == "replace":
                        conn.execute("DELETE FROM bookmarks")
                        conn.execute("DELETE FROM categories")
                        for preview in PREVIEWS_DIR.glob("*"):
                            if preview.is_file():
                                try:
                                    preview.unlink()
                                except OSError:
                                    pass
                    highest = conn.execute(
                        "SELECT COALESCE(MAX(sort_order), -1) FROM categories"
                    ).fetchone()[0]

                    def ensure_category(raw_name: Any, sort_order: Any = None) -> int | None:
                        nonlocal highest, categories_created
                        try:
                            name = _clean_category_name(raw_name)
                        except ValueError:
                            return None
                        row = conn.execute(
                            "SELECT id FROM categories WHERE name = ? COLLATE NOCASE",
                            (name,),
                        ).fetchone()
                        if row:
                            return int(row["id"])
                        if sort_order is None:
                            highest += 1
                            order = highest
                        else:
                            order = int(sort_order)
                        cursor = conn.execute(
                            "INSERT INTO categories (name, sort_order) VALUES (?, ?)",
                            (name, order),
                        )
                        categories_created += 1
                        return int(cursor.lastrowid)

                    for entry in raw_categories:
                        if isinstance(entry, dict):
                            ensure_category(entry.get("name"), entry.get("sort_order"))
                        elif isinstance(entry, str):
                            ensure_category(entry)

                    for item in items:
                        if not isinstance(item, dict):
                            skipped += 1
                            continue
                        try:
                            display, key = normalize_url(str(item.get("url") or ""))
                        except ValueError:
                            skipped += 1
                            continue
                        exists = conn.execute(
                            "SELECT 1 FROM bookmarks WHERE normalized_url = ?", (key,)
                        ).fetchone()
                        if exists:
                            skipped += 1
                            continue
                        category_id = (
                            ensure_category(item.get("category"))
                            if item.get("category")
                            else None
                        )
                        created_at = item.get("created_at")
                        updated_at = item.get("updated_at")
                        created_ts = (
                            float(created_at)
                            if isinstance(created_at, (int, float))
                            else now
                        )
                        updated_ts = (
                            float(updated_at)
                            if isinstance(updated_at, (int, float))
                            else created_ts
                        )
                        conn.execute(
                            "INSERT INTO bookmarks (id, url, normalized_url, title, "
                            "notes, category_id, pinned, icon_url, created_at, updated_at) "
                            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                            (
                                uuid.uuid4().hex[:12],
                                display,
                                key,
                                _clean_title(item.get("title")),
                                _clean_notes(item.get("notes")),
                                category_id,
                                1 if item.get("pinned") else 0,
                                item.get("icon_url")
                                if isinstance(item.get("icon_url"), str)
                                else None,
                                created_ts,
                                updated_ts,
                            ),
                        )
                        added += 1
            finally:
                conn.close()
        return {
            "added": added,
            "skipped": skipped,
            "categories_created": categories_created,
        }


bookmark_store = BookmarkStore()

# --- HTTP API --------------------------------------------------------------

router = APIRouter(prefix="/api/bookmarks", tags=["bookmarks"])


class BookmarkPayload(BaseModel):
    url: str = Field(min_length=1, max_length=MAX_URL)
    title: str = Field(default="", max_length=MAX_TITLE)
    notes: str = Field(default="", max_length=MAX_NOTES + 1000)
    category_id: int | None = None
    pinned: bool = False
    icon_url: str | None = Field(default=None, max_length=MAX_URL)


class CategoryPayload(BaseModel):
    name: str = Field(min_length=1, max_length=MAX_CATEGORY_NAME + 10)


class FetchTitlePayload(BaseModel):
    url: str = Field(min_length=1, max_length=MAX_URL)


class ImportPayload(BaseModel):
    mode: str = "merge"
    data: Any


def _http_error(exc: Exception) -> HTTPException:
    if isinstance(exc, DuplicateBookmark):
        return HTTPException(status_code=409, detail=str(exc))
    if isinstance(exc, KeyError):
        return HTTPException(status_code=404, detail="网址不存在")
    return HTTPException(status_code=400, detail=str(exc))


@router.get("")
def list_bookmarks() -> dict[str, Any]:
    return bookmark_store.list()


@router.post("", status_code=201)
def create_bookmark(payload: BookmarkPayload) -> dict[str, Any]:
    try:
        return bookmark_store.create(
            url=payload.url,
            title=payload.title,
            notes=payload.notes,
            category_id=payload.category_id,
            pinned=payload.pinned,
            icon_url=payload.icon_url,
        )
    except (ValueError, DuplicateBookmark) as exc:
        raise _http_error(exc)


@router.get("/export")
def export_bookmarks() -> Response:
    payload = bookmark_store.export_payload()
    filename = time.strftime("bookmarks-backup-%Y%m%d-%H%M.json")
    return Response(
        content=json.dumps(payload, ensure_ascii=False, indent=2),
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.post("/import")
def import_bookmarks(payload: ImportPayload) -> dict[str, int]:
    if payload.mode not in ("merge", "replace"):
        raise HTTPException(status_code=400, detail="不支持的导入模式")
    raw_bytes = len(json.dumps(payload.data, ensure_ascii=False).encode("utf-8"))
    if raw_bytes > MAX_IMPORT_BYTES:
        raise HTTPException(status_code=413, detail="备份文件过大（上限 2 MB）")
    try:
        return bookmark_store.import_payload(payload.data, payload.mode)
    except ValueError as exc:
        raise _http_error(exc)


@router.post("/fetch-title")
def fetch_title(payload: FetchTitlePayload) -> dict[str, Any]:
    raw = payload.url.strip()
    if not _SCHEME_RE.match(raw):
        raw = "https://" + raw
    try:
        parts = urlsplit(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail="请输入有效的网址")
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        raise HTTPException(status_code=400, detail="请输入有效的 http(s) 网址")
    return fetch_page_title(raw)


@router.get("/favicon")
def favicon(url: str = Query(min_length=1, max_length=MAX_URL), icon: str | None = None) -> FileResponse:
    try:
        parts = urlsplit(url if _SCHEME_RE.match(url) else "https://" + url)
    except ValueError:
        raise HTTPException(status_code=400, detail="网址无效")
    host = (parts.hostname or "").lower()
    if not host:
        raise HTTPException(status_code=400, detail="网址无效")
    key = hashlib.sha1(host.encode("utf-8")).hexdigest()[:20]
    with _favicon_lock:
        cached = next(
            (
                candidate
                for ext in ("png", "jpg", "gif", "webp", "ico")
                if (candidate := FAVICONS_DIR / f"{key}.{ext}").is_file()
            ),
            None,
        )
        if cached is not None:
            sniffed = _sniff_image(cached.read_bytes()[:64])
            mime = sniffed[1] if sniffed else "image/x-icon"
            return FileResponse(
                cached,
                media_type=mime,
                headers={"Cache-Control": "public, max-age=604800"},
            )
        miss = FAVICONS_DIR / f"{key}.miss"
        if miss.is_file() and time.time() - miss.stat().st_mtime < FAVICON_MISS_TTL:
            raise HTTPException(status_code=404, detail="未找到图标")
        fetched = _download_favicon(url, icon)
        if fetched is None:
            try:
                FAVICONS_DIR.mkdir(parents=True, exist_ok=True)
                miss.write_text(str(time.time()), encoding="utf-8")
            except OSError:
                pass
            raise HTTPException(status_code=404, detail="未找到图标")
        data, ext, mime = fetched
        try:
            FAVICONS_DIR.mkdir(parents=True, exist_ok=True)
            target = FAVICONS_DIR / f"{key}.{ext}"
            tmp = target.with_suffix(f".{ext}.tmp")
            tmp.write_bytes(data)
            os.replace(tmp, target)
            miss.unlink(missing_ok=True)
        except OSError:
            pass
        return Response(
            content=data,
            media_type=mime,
            headers={"Cache-Control": "public, max-age=604800"},
        )


@router.get("/categories")
def list_categories() -> list[dict[str, Any]]:
    return bookmark_store.list()["categories"]


@router.post("/categories", status_code=201)
def create_category(payload: CategoryPayload) -> dict[str, Any]:
    try:
        return bookmark_store.create_category(payload.name)
    except DuplicateBookmark:
        raise HTTPException(status_code=409, detail="已存在同名分类")
    except ValueError as exc:
        raise _http_error(exc)


@router.put("/categories/{category_id}")
def rename_category(category_id: int, payload: CategoryPayload) -> dict[str, Any]:
    try:
        return bookmark_store.rename_category(category_id, payload.name)
    except (ValueError, KeyError) as exc:
        raise _http_error(exc)


@router.delete("/categories/{category_id}")
def delete_category(category_id: int) -> dict[str, bool]:
    if not bookmark_store.delete_category(category_id):
        raise HTTPException(status_code=404, detail="分类不存在")
    return {"ok": True}


@router.put("/{bookmark_id}/preview")
async def upload_preview(bookmark_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
    data = await file.read(MAX_PREVIEW_BYTES + 1)
    try:
        return bookmark_store.set_preview(bookmark_id, data)
    except (ValueError, KeyError) as exc:
        raise _http_error(exc)


@router.delete("/{bookmark_id}/preview")
def remove_preview(bookmark_id: str) -> dict[str, Any]:
    try:
        return bookmark_store.clear_preview(bookmark_id)
    except (ValueError, KeyError) as exc:
        raise _http_error(exc)


@router.get("/{bookmark_id}/preview")
def get_preview(bookmark_id: str) -> FileResponse:
    found = bookmark_store.preview_path(bookmark_id)
    if found is None:
        raise HTTPException(status_code=404, detail="没有预览图")
    path, mime = found
    return FileResponse(
        path,
        media_type=mime,
        headers={"Cache-Control": "public, max-age=31536000, immutable"},
    )


@router.put("/{bookmark_id}")
def update_bookmark(bookmark_id: str, payload: BookmarkPayload) -> dict[str, Any]:
    try:
        return bookmark_store.update(
            bookmark_id,
            url=payload.url,
            title=payload.title,
            notes=payload.notes,
            category_id=payload.category_id,
            pinned=payload.pinned,
            icon_url=payload.icon_url,
        )
    except (ValueError, DuplicateBookmark, KeyError) as exc:
        raise _http_error(exc)


@router.delete("/{bookmark_id}")
def delete_bookmark(bookmark_id: str) -> dict[str, bool]:
    if not bookmark_store.delete(bookmark_id):
        raise HTTPException(status_code=404, detail="网址不存在")
    return {"ok": True}


_favicon_lock = threading.Lock()
