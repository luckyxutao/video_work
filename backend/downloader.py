"""yt-dlp wrapper: URL parsing, task queue, progress tracking."""

from __future__ import annotations

import glob
import hashlib
import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
import uuid
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yt_dlp
from yt_dlp.downloader import external as _ytdlp_external
from yt_dlp.networking import Request

from history import history_store
from simplify import to_simplified

try:
    import Cryptodome  # noqa: F401

    _HAS_CRYPTODOME = True
except ImportError:
    _HAS_CRYPTODOME = False

BASE_DIR = Path(__file__).resolve().parent
DOWNLOAD_DIR = Path(
    os.environ.get("VIDEO_WORK_DOWNLOAD_DIR", str(BASE_DIR / "downloads"))
).expanduser().resolve()
DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
from paths import migrate_legacy_file

TASKS_STORE = migrate_legacy_file("tasks.json")

DEFAULT_MAX_CONCURRENCY = 4
MAX_CONCURRENCY_LIMIT = 16


def _max_concurrency_from_env() -> int:
    """Concurrent download tasks from VIDEO_WORK_MAX_CONCURRENCY (1-16)."""
    raw = os.environ.get("VIDEO_WORK_MAX_CONCURRENCY", "").strip()
    if not raw:
        return DEFAULT_MAX_CONCURRENCY
    try:
        value = int(raw)
    except ValueError:
        return DEFAULT_MAX_CONCURRENCY
    return max(1, min(value, MAX_CONCURRENCY_LIMIT))

def _find_ffmpeg() -> str | None:
    """FFMPEG_LOCATION env var > bundled vendor/ffmpeg > system PATH."""
    configured = os.environ.get("FFMPEG_LOCATION")
    if configured:
        candidate = Path(configured).expanduser()
        if candidate.is_file():
            return str(candidate)
        if candidate.is_dir():
            exe = candidate / ("ffmpeg.exe" if os.name == "nt" else "ffmpeg")
            return str(exe) if exe.is_file() else str(candidate)
        found = shutil.which(configured)
        if found:
            return found

    exe_name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
    for root in (BASE_DIR / "vendor" / "ffmpeg", BASE_DIR.parent / "tools" / "ffmpeg"):
        if root.is_dir():
            matches = sorted(root.rglob(exe_name))
            if matches:
                return str(matches[0])

    return shutil.which("ffmpeg")


FFMPEG_LOCATION = _find_ffmpeg()

# yt-dlp's FFmpegFD.available() ignores ffmpeg_location (upstream FIXME)
# and only checks PATH. Add the bundled binary's directory so partial
# downloads and external-downloader selection see it.
if FFMPEG_LOCATION:
    _ffmpeg_path = Path(FFMPEG_LOCATION)
    _ffmpeg_dir = _ffmpeg_path.parent if _ffmpeg_path.is_file() else _ffmpeg_path
    if _ffmpeg_dir.is_dir():
        os.environ["PATH"] = (
            str(_ffmpeg_dir) + os.pathsep + os.environ.get("PATH", "")
        )

TERMINAL_STATUSES = {"finished", "error", "cancelled"}

QUALITY_HEIGHTS = {
    "2160p": 2160,
    "1440p": 1440,
    "1080p": 1080,
    "720p": 720,
    "480p": 480,
    "360p": 360,
}
AUDIO_FORMATS = {"mp3", "m4a"}
HLS_DOWNLOADERS = {"auto", "native", "ffmpeg"}


def _fmt_bytes(num: float | None) -> str:
    if not num:
        return "0B"
    value = float(num)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if value < 1024 or unit == "TiB":
            return f"{value:.0f}{unit}" if unit == "B" else f"{value:.1f}{unit}"
        value /= 1024
    return f"{value:.1f}TiB"


def _fmt_elapsed(seconds: float) -> str:
    total = max(0, int(seconds))
    hours, remainder = divmod(total, 3600)
    minutes, secs = divmod(remainder, 60)
    if hours:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def _fmt_clock(seconds: float | None) -> str:
    if seconds is None:
        return "结尾"
    total = max(0, int(seconds))
    hours, remainder = divmod(total, 3600)
    minutes, secs = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}"


def _file_clock(seconds: float | None) -> str:
    if seconds is None:
        return "end"
    total = max(0, int(seconds))
    hours, remainder = divmod(total, 3600)
    minutes, secs = divmod(remainder, 60)
    return f"{hours:02d}-{minutes:02d}-{secs:02d}"

VIDEO_EXTS = {".mp4", ".mkv", ".webm", ".mov", ".avi", ".flv", ".ts"}
AUDIO_EXTS = {".mp3", ".m4a", ".opus", ".flac", ".wav", ".ogg", ".aac"}


class DownloadCancelled(Exception):
    """Raised inside yt-dlp hooks to abort a running download."""


def _download_error_hint(message: str) -> str | None:
    lowered = message.lower()
    if "410" in message or "gone" in lowered:
        return (
            "服务器返回 410 Gone：链接可能已失效或被一次性使用，"
            "也可能缺少正确的 Referer / User-Agent / Cookie。"
            "请重新解析并填写对应请求头后重试。"
        )
    if "403" in message or "forbidden" in lowered:
        return (
            "服务器拒绝访问（403）：请尝试填写 Referer / User-Agent，"
            "或在高级选项读取浏览器 Cookie。"
        )
    return None


_download_ctx = threading.local()
_OriginalPopen = _ytdlp_external.Popen


def _rewrite_ffmpeg_cmd(cmd: list[Any]) -> list[Any]:
    """Force visible errors and allow disguised HLS segment extensions."""
    cmd = list(cmd)
    for index, item in enumerate(cmd[:-1]):
        if item == "-loglevel":
            cmd[index + 1] = "warning"
            break
    options: list[Any] = []
    if "-allowed_extensions" not in cmd:
        options.extend(["-allowed_extensions", "ALL"])
    if "-allowed_segment_extensions" not in cmd:
        options.extend(["-allowed_segment_extensions", "ALL"])
    if "-extension_picky" not in cmd:
        options.extend(["-extension_picky", "0"])
    if options:
        insert_at = [
            index
            for index, item in enumerate(cmd)
            if item == "-i"
            and index + 1 < len(cmd)
            and ".m3u8" in str(cmd[index + 1]).lower()
        ]
        for index in reversed(insert_at):
            cmd[index:index] = options
    return cmd


class _TaskPopen(_OriginalPopen):  # type: ignore[misc,name-defined]
    """Track child processes and forward ffmpeg stderr into the task log."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        task = getattr(_download_ctx, "task", None)
        cmd = args[0] if args else None
        if task is not None and task.direct_connection:
            # ffmpeg reads http_proxy/https_proxy from its environment, so drop
            # them to make direct mode truly bypass system/environment proxies.
            base_env = kwargs.get("env") or os.environ
            kwargs["env"] = {
                key: value
                for key, value in base_env.items()
                if "proxy" not in key.lower()
            }
        is_ffmpeg = (
            isinstance(cmd, (list, tuple))
            and bool(cmd)
            and os.path.basename(str(cmd[0])).lower().startswith("ffmpeg")
        )
        if task is not None and is_ffmpeg:
            # yt-dlp passes -loglevel quiet when the quiet option is set,
            # which hides the real ffmpeg error. Force warnings through.
            # Also allow HLS segments disguised as .jpeg etc.
            cmd = _rewrite_ffmpeg_cmd(list(cmd))
            args = (cmd, *args[1:])

        capture = task is not None and is_ffmpeg and kwargs.get("stderr") is None
        if capture:
            kwargs["stderr"] = subprocess.PIPE
        super().__init__(*args, **kwargs)
        if task is not None:
            task._proc = self
        if capture and self.stderr is not None:
            self._stderr_thread = threading.Thread(
                target=self._pump_stderr,
                args=(task,),
                name=f"ffmpeg-log-{task.id}",
                daemon=True,
            )
            self._stderr_thread.start()
        else:
            self._stderr_thread = None

    def _pump_stderr(self, task: "Task") -> None:
        stream = self.stderr
        if stream is None:
            return
        try:
            for raw in iter(stream.readline, b""):
                line = raw.decode("utf-8", "replace").strip()
                if not line:
                    continue
                # Drop ffmpeg's progress lines (they use \r, not \n).
                if line.startswith(
                    ("frame=", "size=", "time=", "bitrate=", "speed=")
                ):
                    continue
                task._ffmpeg_tail.append(line)
                task.add_log(f"[ffmpeg] {line}")
        except Exception:  # noqa: BLE001 - reader thread must never crash
            pass

    def wait(self, *args: Any, **kwargs: Any) -> Any:
        try:
            return super().wait(*args, **kwargs)
        finally:
            thread = getattr(self, "_stderr_thread", None)
            if thread is not None:
                thread.join(timeout=2)
            task = getattr(_download_ctx, "task", None)
            if task is not None and task._proc is self:
                task._proc = None


# FFmpegFD spawns ffmpeg directly and never calls our progress hooks,
# so registering its Popen is the only way to make pause effective.
_ytdlp_external.Popen = _TaskPopen


def _clean_formats(info: dict[str, Any]) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    for f in info.get("formats") or []:
        vcodec = f.get("vcodec")
        acodec = f.get("acodec")
        ext = f.get("ext")
        protocol = str(f.get("protocol") or "")
        # Skip storyboards / metadata pseudo-formats.
        if protocol.startswith("mhtml") or ext in ("mhtml", "html", "json"):
            continue
        # Unknown codecs (None) count as present, matching yt-dlp's own
        # format selectors. A media-only HLS playlist (no #EXT-X-STREAM-INF)
        # exposes exactly one such muxed format; dropping it would make the
        # UI think the video has no video formats at all.
        has_video = vcodec != "none"
        has_audio = acodec != "none"
        if not has_video and not has_audio:
            continue

        height = f.get("height")
        resolution = f.get("resolution")
        if not resolution and height:
            resolution = f"{height}p"

        cleaned.append(
            {
                "format_id": str(f.get("format_id")),
                "ext": f.get("ext"),
                "resolution": resolution,
                "height": height,
                "fps": f.get("fps"),
                "vcodec": None if vcodec == "none" else vcodec,
                "acodec": None if acodec == "none" else acodec,
                "filesize": f.get("filesize") or f.get("filesize_approx"),
                "tbr": f.get("tbr"),
                "note": f.get("format_note"),
                "has_video": has_video,
                "has_audio": has_audio,
            }
        )

    cleaned.sort(
        key=lambda f: (f["has_video"], f["height"] or 0, f["tbr"] or 0),
        reverse=True,
    )
    return cleaned


def _mask_proxy(proxy: str) -> str:
    if "@" not in proxy:
        return proxy
    head, tail = proxy.rsplit("@", 1)
    if "://" in head:
        scheme, creds = head.split("://", 1)
        user = creds.split(":", 1)[0]
        return f"{scheme}://{user}:***@{tail}"
    return f"***@{tail}"


def _apply_request_options(
    opts: dict[str, Any],
    *,
    cookies_from_browser: str | None = None,
    referer: str | None = None,
    user_agent: str | None = None,
    proxy: str | None = None,
    direct_connection: bool = True,
) -> None:
    if cookies_from_browser:
        opts["cookiesfrombrowser"] = (cookies_from_browser,)
    if direct_connection:
        # An empty proxy string tells yt-dlp to bypass system proxies.
        opts["proxy"] = ""
    elif proxy:
        opts["proxy"] = proxy
    headers: dict[str, str] = {}
    if referer:
        headers["Referer"] = referer
    if user_agent:
        headers["User-Agent"] = user_agent
    if headers:
        opts["http_headers"] = headers


def parse_url(
    url: str,
    *,
    cookies_from_browser: str | None = None,
    referer: str | None = None,
    user_agent: str | None = None,
    proxy: str | None = None,
    direct_connection: bool = True,
) -> dict[str, Any]:
    """Fetch metadata + available formats without downloading."""
    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "noplaylist": True,
    }
    _apply_request_options(
        opts,
        cookies_from_browser=cookies_from_browser,
        referer=referer,
        user_agent=user_agent,
        proxy=proxy,
        direct_connection=direct_connection,
    )
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)

    if not info:
        raise ValueError("无法解析该链接")

    if info.get("_type") == "playlist":
        entries = [e for e in info.get("entries") or [] if e]
        if not entries:
            raise ValueError("该链接不包含可下载的视频")
        info = entries[0]

    return {
        "id": info.get("id"),
        "title": info.get("title") or info.get("id") or url,
        "thumbnail": info.get("thumbnail"),
        "duration": info.get("duration"),
        "uploader": info.get("uploader") or info.get("channel"),
        "webpage_url": info.get("webpage_url") or url,
        "is_live": bool(info.get("is_live")),
        "formats": _clean_formats(info),
    }


@dataclass
class Task:
    id: str
    url: str
    format_id: str | None
    format_label: str | None
    format_has_audio: bool
    audio_only: bool
    download_dir: str | None = None
    quality: str | None = None
    audio_format: str | None = None
    cookies_from_browser: str | None = None
    referer: str | None = None
    user_agent: str | None = None
    concurrent_fragments: int | None = None
    hls_downloader: str | None = None
    proxy: str | None = None
    direct_connection: bool = True
    start_time: float | None = None
    end_time: float | None = None
    temp_key: str | None = None
    has_partial: bool = False
    partial_bytes: int = 0
    started_at: float | None = None
    _proc: Any = field(default=None, repr=False, compare=False, init=False)
    _ffmpeg_tail: deque[str] = field(
        default_factory=lambda: deque(maxlen=20),
        repr=False,
        compare=False,
        init=False,
    )
    title: str | None = None
    output_name: str | None = None
    status: str = "queued"  # queued | downloading | processing | finished | error | cancelled
    percent: float = 0.0
    speed: float | None = None
    eta: int | None = None
    downloaded_bytes: int = 0
    total_bytes: int | None = None
    filepath: str | None = None
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    cancel_requested: bool = False
    logs: deque[str] = field(
        default_factory=lambda: deque(maxlen=400), repr=False, compare=False
    )
    _log_lock: threading.Lock = field(
        default_factory=threading.Lock, repr=False, compare=False, init=False
    )

    def output_dir(self) -> Path:
        """Directory that receives the finished file (base dir + folder)."""
        directory = (
            Path(self.download_dir).expanduser()
            if self.download_dir
            else DOWNLOAD_DIR
        )
        if self.output_name:
            directory = directory / self.output_name
        return directory

    def snapshot(self) -> dict[str, Any]:
        path = Path(self.filepath) if self.filepath else None
        return {
            "id": self.id,
            "url": self.url,
            "title": self.title,
            "output_name": self.output_name,
            "download_dir": self.download_dir,
            "format_label": self.format_label,
            "audio_only": self.audio_only,
            "status": self.status,
            "percent": round(self.percent, 1),
            "speed": self.speed,
            "eta": self.eta,
            "downloaded_bytes": self.downloaded_bytes,
            "total_bytes": self.total_bytes,
            "filename": path.name if path else None,
            "save_dir": str(path.parent if path else self.output_dir()),
            "has_file": bool(path and path.exists()),
            "error": self.error,
            "created_at": self.created_at,
            "has_partial": self.has_partial,
            "partial_bytes": self.partial_bytes,
            "start_time": self.start_time,
            "end_time": self.end_time,
            "logs": self._logs_snapshot(),
        }

    def to_store(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "url": self.url,
            "title": self.title,
            "output_name": self.output_name,
            "download_dir": self.download_dir,
            "format_id": self.format_id,
            "format_label": self.format_label,
            "format_has_audio": self.format_has_audio,
            "audio_only": self.audio_only,
            "quality": self.quality,
            "audio_format": self.audio_format,
            "cookies_from_browser": self.cookies_from_browser,
            "referer": self.referer,
            "user_agent": self.user_agent,
            "concurrent_fragments": self.concurrent_fragments,
            "hls_downloader": self.hls_downloader,
            "proxy": self.proxy,
            "direct_connection": self.direct_connection,
            "start_time": self.start_time,
            "end_time": self.end_time,
            "temp_key": self.temp_key,
            "status": self.status,
            "percent": self.percent,
            "filepath": self.filepath,
            "error": self.error,
            "created_at": self.created_at,
        }

    def _logs_snapshot(self) -> list[str]:
        with self._log_lock:
            return list(self.logs)

    def add_log(self, message: Any, level: str = "info") -> None:
        text = str(message).strip()
        if not text:
            return
        tag = {"warning": "WARN", "error": "ERROR"}.get(level)
        prefix = f"{tag} " if tag else ""
        stamp = time.strftime("%H:%M:%S")
        with self._log_lock:
            self.logs.append(f"[{stamp}] {prefix}{text}")


class TaskLogger:
    """Route yt-dlp output into the task's bounded log buffer."""

    def __init__(self, task: Task) -> None:
        self.task = task
        self._recent_debug: deque[str] = deque(maxlen=32)

    def debug(self, message: Any) -> None:
        text = str(message).strip()
        if not text:
            return
        # yt-dlp emits some debug lines once per fragment (e.g. Windows
        # file-locking warnings); drop repeats so they don't flood the
        # bounded log buffer.
        if text in self._recent_debug:
            return
        self._recent_debug.append(text)
        self.task.add_log(text)

    def info(self, message: Any) -> None:
        self.task.add_log(message)

    def warning(self, message: Any) -> None:
        self.task.add_log(message, level="warning")

    def error(self, message: Any) -> None:
        self.task.add_log(message, level="error")


def _resolve_output(
    ydl: yt_dlp.YoutubeDL, info: dict[str, Any], output_dir: Path
) -> Path:
    """Find the final file after download / merge / audio extraction."""
    candidates: list[Path] = []

    for rd in info.get("requested_downloads") or []:
        fp = rd.get("filepath")
        if fp:
            candidates.append(Path(fp))

    try:
        candidates.append(Path(ydl.prepare_filename(info)))
    except Exception:
        pass

    expanded: list[Path] = []
    for c in candidates:
        expanded.append(c)
        expanded.append(c.with_suffix(".mp3"))

    for c in expanded:
        if c.exists() and c.is_file():
            return c

    # Fallback: newest file that contains the video id.
    video_id = str(info.get("id") or "")
    if video_id:
        matches = [
            p
            for p in output_dir.glob(f"*{glob.escape(video_id)}*")
            if p.is_file()
            and p.suffix.lower() in (VIDEO_EXTS | AUDIO_EXTS)
        ]
        if matches:
            matches.sort(key=lambda p: p.stat().st_mtime, reverse=True)
            return matches[0]

    raise RuntimeError("下载已完成，但未找到输出文件")


PREVIEW_NAME = "preview.mp4"
_preview_lock = threading.Lock()


def partial_file(task: Task) -> Path | None:
    """Largest unfinished file of a task (excluding resume state / previews)."""
    if not task.temp_key:
        return None
    temp_dir = DOWNLOAD_DIR / f".tmp-{task.temp_key}"
    if not temp_dir.is_dir():
        return None
    candidates = [
        path
        for path in temp_dir.rglob("*")
        if path.is_file()
        and not path.name.endswith(".ytdl")
        and path.name != PREVIEW_NAME
    ]
    if not candidates:
        return None
    try:
        return max(candidates, key=lambda path: path.stat().st_size)
    except OSError:
        return None


def build_preview(task: Task) -> Path:
    """Remux the unfinished file into a playable MP4."""
    partial = partial_file(task)
    if partial is None or partial.stat().st_size == 0:
        raise FileNotFoundError("没有已下载的部分文件")

    preview = partial.parent / PREVIEW_NAME
    if (
        preview.is_file()
        and preview.stat().st_size > 0
        and preview.stat().st_mtime >= partial.stat().st_mtime
    ):
        return preview

    if FFMPEG_LOCATION:
        candidate = Path(FFMPEG_LOCATION)
        ffmpeg = str(candidate / "ffmpeg.exe") if candidate.is_dir() else str(candidate)
    else:
        ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("未找到 ffmpeg")

    cmd = [
        ffmpeg,
        "-y",
        "-i",
        str(partial),
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        str(preview),
    ]
    with _preview_lock:
        result = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=300,
        )
    if result.returncode != 0 or not preview.is_file():
        tail = (result.stderr or "").strip().splitlines()[-6:]
        raise RuntimeError("；".join(tail) or "ffmpeg 无法读取未完成文件")
    return preview


def _section_suffix(task: Task) -> str:
    if task.start_time is None and task.end_time is None:
        return ""
    start = _file_clock(task.start_time or 0)
    end = _file_clock(task.end_time)
    return f" [{start}-{end}]"


def _absolutize_tag_uri(line: str, base_url: str) -> str:
    def repl(match: re.Match[str]) -> str:
        return f'URI="{urllib.parse.urljoin(base_url, match.group(1))}"'

    return re.sub(r'URI="([^"]*)"', repl, line)


def _trim_hls_playlist(
    manifest: str, start: float, end: float | None, base_url: str
) -> str | None:
    """Keep only the media segments overlapping [start, end)."""
    lines = [line.strip() for line in manifest.splitlines()]
    if any(line.startswith("#EXT-X-STREAM-INF") for line in lines):
        return None
    if any(line.startswith("#EXT-X-I-FRAMES-ONLY") for line in lines):
        return None
    if not any(line.startswith("#EXT-X-ENDLIST") for line in lines):
        return None

    header: list[str] = []
    active_key: str | None = None
    active_map: str | None = None
    saw_map = False
    saw_segment = False
    pending_key: str | None = None
    pending_discontinuity = False
    segments: list[dict[str, Any]] = []
    extinf: float | None = None
    byterange: tuple[int, int] | None = None
    byte_range_end = 0
    cumulative = 0.0
    sequence = 0

    for line in lines:
        if not line:
            continue
        if line.startswith("#EXT-X-MEDIA-SEQUENCE"):
            try:
                sequence = int(line.split(":", 1)[1].strip())
            except ValueError:
                return None
            continue
        if line.startswith("#EXT-X-MAP"):
            if saw_segment or saw_map:
                return None
            saw_map = True
            active_map = _absolutize_tag_uri(line, base_url)
            sequence += 1
            continue
        if line.startswith("#EXT-X-KEY"):
            active_key = _absolutize_tag_uri(line, base_url)
            pending_key = active_key
            continue
        if line.startswith("#EXT-X-DISCONTINUITY") and not line.startswith(
            "#EXT-X-DISCONTINUITY-SEQUENCE"
        ):
            pending_discontinuity = True
            continue
        if line.startswith("#EXTINF"):
            try:
                extinf = float(line.split(":", 1)[1].split(",", 1)[0])
            except (ValueError, IndexError):
                return None
            continue
        if line.startswith("#EXT-X-BYTERANGE"):
            raw = line.split(":", 1)[1].strip()
            parts = raw.split("@")
            try:
                length = int(parts[0])
                offset = int(parts[1]) if len(parts) == 2 else byte_range_end
            except ValueError:
                return None
            byterange = (length, offset)
            continue
        if line.startswith("#EXT-X-GAP"):
            continue
        if line.startswith("#"):
            if not saw_segment and line.startswith(
                (
                    "#EXT-X-VERSION",
                    "#EXT-X-TARGETDURATION",
                    "#EXT-X-PLAYLIST-TYPE",
                    "#EXT-X-INDEPENDENT-SEGMENTS",
                    "#EXT-X-DISCONTINUITY-SEQUENCE",
                )
            ):
                header.append(line)
            continue

        if extinf is None:
            return None
        tags: list[str] = []
        if pending_key is not None:
            tags.append(pending_key)
            pending_key = None
        if pending_discontinuity:
            tags.append("#EXT-X-DISCONTINUITY")
            pending_discontinuity = False
        tags.append(f"#EXTINF:{extinf:g},")
        if byterange is not None:
            length, offset = byterange
            tags.append(f"#EXT-X-BYTERANGE:{length}@{offset}")
            byte_range_end = offset + length
            byterange = None

        segment_start = cumulative
        segment_end = cumulative + extinf
        cumulative = segment_end
        segments.append(
            {
                "url": urllib.parse.urljoin(base_url, line),
                "tags": tags,
                "start": segment_start,
                "end": segment_end,
                "key": active_key,
                "sequence": sequence,
            }
        )
        sequence += 1
        saw_segment = True
        extinf = None

    selected = [
        segment
        for segment in segments
        if segment["end"] > start
        and (end is None or segment["start"] < end)
    ]
    if not selected:
        return None

    first = selected[0]
    media_sequence = first["sequence"] - (1 if active_map else 0)
    output: list[str] = ["#EXTM3U", *header]
    output.append(f"#EXT-X-MEDIA-SEQUENCE:{max(0, media_sequence)}")
    if active_map is not None:
        output.append(active_map)
    if first["key"] and first["key"] not in first["tags"]:
        output.append(first["key"])
    for segment in selected:
        output.extend(segment["tags"])
        output.append(segment["url"])
    output.append("#EXT-X-ENDLIST")
    return "\n".join(output) + "\n"


def _native_partial_download(
    task: Task, opts: dict[str, Any], output_dir: Path
) -> str | None:
    """Download only the requested time range using native HLS fragments."""
    probe_opts = dict(opts)
    probe_opts.pop("download_ranges", None)
    probe_opts.pop("external_downloader", None)

    with yt_dlp.YoutubeDL(probe_opts) as ydl:
        info = ydl.extract_info(task.url, download=False)
        if not info or info.get("is_live"):
            return None
        if info.get("_type") == "playlist":
            entries = [e for e in info.get("entries") or [] if e]
            if not entries:
                return None
            info = entries[0]

        formats = info.get("formats") or []
        selector = ydl.format_selector
        if not formats or selector is None:
            return None
        try:
            selected = ydl._select_formats(formats, selector)
        except Exception:  # noqa: BLE001 - format selector internals
            return None
        if len(selected) != 1:
            return None
        fmt = selected[0]
        if fmt.get("requested_formats"):
            return None
        if fmt.get("protocol") not in ("m3u8", "m3u8_native"):
            return None

        playlist_url = fmt.get("url")
        manifest = fmt.get("hls_media_playlist_data")
        base_url = playlist_url or ""
        if not manifest:
            if not playlist_url:
                return None
            response = ydl.urlopen(
                Request(
                    playlist_url,
                    headers=fmt.get("http_headers") or {},
                )
            )
            manifest = response.read().decode("utf-8", "replace")
            base_url = response.url or playlist_url

        trimmed = _trim_hls_playlist(
            manifest, task.start_time or 0.0, task.end_time, base_url
        )
        if not trimmed:
            return None
        if not _HAS_CRYPTODOME and re.search(
            r"#EXT-X-KEY:.*METHOD=AES-128", trimmed
        ):
            return None
        if "METHOD=SAMPLE-AES" in trimmed:
            return None

        new_info = ydl._copy_infodict(info)
        new_info.update(fmt)
        new_info["hls_media_playlist_data"] = trimmed
        new_info["protocol"] = "m3u8_native"
        new_info.pop("section_start", None)
        new_info.pop("section_end", None)

        from yt_dlp.downloader.hls import HlsFD

        if not HlsFD.can_download(
            trimmed, new_info, ydl.params.get("allow_unplayable_formats")
        ):
            return None

        task.add_log("使用原生 HLS 分片下载目标时间段（多分片并发）")
        ydl.process_info(new_info)
        return str(_resolve_output(ydl, new_info, output_dir))


def _download_key(task: Task) -> str:
    """Stable key so the same URL + format resumes in the same temp dir."""
    if task.audio_only:
        selector = f"audio-{task.audio_format or 'mp3'}"
    elif task.quality:
        selector = task.quality
    elif task.format_id:
        selector = f"format-{task.format_id}"
    else:
        selector = "best"
    raw = (
        f"{task.url}|{selector}|"
        f"{task.start_time}|{task.end_time}"
    )
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


class TaskManager:
    def __init__(self, max_workers: int | None = None) -> None:
        if max_workers is None:
            max_workers = _max_concurrency_from_env()
        self.max_workers = max_workers
        self._tasks: dict[str, Task] = {}
        self._active_keys: dict[str, str] = {}
        self._lock = threading.Lock()
        self._persist_lock = threading.Lock()
        self._executor = ThreadPoolExecutor(
            max_workers=max_workers, thread_name_prefix="ytdlp"
        )
        self._load()

    def _persist(self) -> None:
        with self._lock:
            payload = [task.to_store() for task in self._tasks.values()]
        tmp = TASKS_STORE.with_suffix(".json.tmp")
        with self._persist_lock:
            try:
                tmp.write_text(
                    json.dumps(payload, ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
                os.replace(tmp, TASKS_STORE)
            except OSError:
                pass

    def _load(self) -> None:
        try:
            raw = json.loads(TASKS_STORE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        if not isinstance(raw, list):
            return
        restored = False
        resume: list[Task] = []
        for item in raw:
            if not isinstance(item, dict) or not item.get("url"):
                continue
            try:
                task = Task(
                    id=item.get("id") or uuid.uuid4().hex[:12],
                    url=item["url"],
                    format_id=item.get("format_id"),
                    format_label=item.get("format_label"),
                    format_has_audio=bool(item.get("format_has_audio")),
                    audio_only=bool(item.get("audio_only")),
                    download_dir=(
                        item.get("download_dir")
                        if isinstance(item.get("download_dir"), str)
                        else None
                    ),
                    quality=item.get("quality"),
                    audio_format=item.get("audio_format"),
                    cookies_from_browser=item.get("cookies_from_browser"),
                    referer=item.get("referer"),
                    user_agent=item.get("user_agent"),
                    concurrent_fragments=item.get("concurrent_fragments"),
                    hls_downloader=item.get("hls_downloader"),
                    proxy=item.get("proxy"),
                    direct_connection=bool(
                        # Tasks stored before this flag existed should keep
                        # using their configured proxy.
                        item.get("direct_connection", not item.get("proxy"))
                    ),
                    start_time=item.get("start_time"),
                    end_time=item.get("end_time"),
                    temp_key=item.get("temp_key"),
                    title=item.get("title"),
                    output_name=item.get("output_name"),
                    status=item.get("status") or "cancelled",
                    percent=float(item.get("percent") or 0),
                    filepath=item.get("filepath"),
                    error=item.get("error"),
                    created_at=float(item.get("created_at") or time.time()),
                )
            except (TypeError, ValueError):
                continue
            if not task.temp_key:
                task.temp_key = _download_key(task)
            if task.status in {"queued", "downloading", "processing"}:
                task.status = "queued"
                task.error = None
                task.add_log(
                    "检测到未完成的任务，后端启动后自动继续下载",
                    level="warning",
                )
                resume.append(task)
            partial = partial_file(task)
            if partial is not None and task.status != "finished":
                task.has_partial = True
                try:
                    task.partial_bytes = partial.stat().st_size
                except OSError:
                    task.partial_bytes = 0
            if (
                history_store.was_missing
                and task.status == "finished"
                and task.filepath
            ):
                history_store.seed(task)
            self._tasks[task.id] = task
            restored = True
        if restored:
            self._persist()
        for task in resume:
            if not task.temp_key:
                continue
            with self._lock:
                if task.temp_key in self._active_keys:
                    task.status = "cancelled"
                    task.add_log(
                        "检测到重复任务，已暂停", level="warning"
                    )
                    continue
                self._active_keys[task.temp_key] = task.id
            self._executor.submit(self._run, task)
        if resume:
            self._persist()

    def create(
        self,
        *,
        url: str,
        title: str | None,
        output_name: str | None = None,
        download_dir: str | None = None,
        format_id: str | None,
        format_label: str | None,
        format_has_audio: bool,
        audio_only: bool,
        quality: str | None = None,
        audio_format: str | None = None,
        cookies_from_browser: str | None = None,
        referer: str | None = None,
        user_agent: str | None = None,
        concurrent_fragments: int | None = None,
        hls_downloader: str | None = None,
        proxy: str | None = None,
        direct_connection: bool = True,
        start_time: float | None = None,
        end_time: float | None = None,
    ) -> Task:
        task = Task(
            id=uuid.uuid4().hex[:12],
            url=url,
            title=title,
            output_name=output_name,
            download_dir=download_dir,
            format_id=format_id,
            format_label=format_label,
            format_has_audio=format_has_audio,
            audio_only=audio_only,
            quality=quality,
            audio_format=audio_format,
            cookies_from_browser=cookies_from_browser,
            referer=referer,
            user_agent=user_agent,
            concurrent_fragments=concurrent_fragments,
            hls_downloader=hls_downloader,
            proxy=proxy,
            direct_connection=direct_connection,
            start_time=start_time,
            end_time=end_time,
        )
        task.temp_key = _download_key(task)
        with self._lock:
            if task.temp_key in self._active_keys:
                raise ValueError("相同链接和格式的任务正在下载中，请等待完成")
            self._active_keys[task.temp_key] = task.id
            self._tasks[task.id] = task
        self._executor.submit(self._run, task)
        self._persist()
        return task

    def get(self, task_id: str) -> Task | None:
        return self._tasks.get(task_id)

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            tasks = sorted(
                self._tasks.values(), key=lambda t: t.created_at, reverse=True
            )
        return [t.snapshot() for t in tasks]

    def cancel(self, task_id: str) -> bool:
        task = self._tasks.get(task_id)
        if not task or task.status in TERMINAL_STATUSES:
            return False
        task.cancel_requested = True
        if task.status == "queued":
            task.status = "cancelled"
        proc = task._proc
        if proc is not None:
            try:
                proc.kill()
            except Exception:  # noqa: BLE001 - process may have just exited
                pass
        self._persist()
        return True

    def remove(self, task_id: str, delete_files: bool = True) -> bool:
        task = self._tasks.get(task_id)
        if not task:
            return False
        if task.status not in TERMINAL_STATUSES:
            raise ValueError("任务仍在进行中，请先暂停")
        with self._lock:
            self._tasks.pop(task_id, None)
            key_in_use = task.temp_key in self._active_keys
        if delete_files and task.temp_key and not key_in_use:
            shutil.rmtree(
                DOWNLOAD_DIR / f".tmp-{task.temp_key}", ignore_errors=True
            )
        self._persist()
        return True

    def retry(self, task_id: str) -> Task:
        task = self._tasks.get(task_id)
        if not task:
            raise KeyError(task_id)
        if task.status not in TERMINAL_STATUSES:
            raise ValueError("任务尚未结束，请先暂停")
        return self.create(
            url=task.url,
            title=task.title,
            output_name=task.output_name,
            download_dir=task.download_dir,
            format_id=task.format_id,
            format_label=task.format_label,
            format_has_audio=task.format_has_audio,
            audio_only=task.audio_only,
            quality=task.quality,
            audio_format=task.audio_format,
            cookies_from_browser=task.cookies_from_browser,
            referer=task.referer,
            user_agent=task.user_agent,
            concurrent_fragments=task.concurrent_fragments,
            hls_downloader=task.hls_downloader,
            proxy=task.proxy,
            direct_connection=task.direct_connection,
            start_time=task.start_time,
            end_time=task.end_time,
        )

    def _run(self, task: Task) -> None:
        try:
            self._download(task)
        except Exception as exc:  # noqa: BLE001 - surface any yt-dlp failure to UI
            if task.cancel_requested or isinstance(exc, DownloadCancelled):
                task.status = "cancelled"
                task.add_log(
                    "任务已暂停，未完成的文件可用于续传", level="warning"
                )
            else:
                task.status = "error"
                detail = str(exc) or exc.__class__.__name__
                if task._ffmpeg_tail:
                    tail = "\n".join(list(task._ffmpeg_tail)[-6:])
                    detail = f"{detail}\n{tail}"
                hint = _download_error_hint(detail)
                if hint:
                    detail = f"{detail}\n提示：{hint}"
                task.error = detail
                task.add_log(detail, level="error")
        finally:
            if task.temp_key:
                with self._lock:
                    if self._active_keys.get(task.temp_key) == task.id:
                        self._active_keys.pop(task.temp_key, None)
            self._persist()

    def _format_selector(self, task: Task) -> str:
        # "Auto best" always aims at the best video stream plus the best
        # audio stream, falling back to the best muxed format when the site
        # has no separate streams.
        if task.quality:
            height = QUALITY_HEIGHTS.get(task.quality)
            if height:
                return f"bv*[height<={height}]+ba/b[height<={height}]/b"
            return "bv*+ba/b"
        if not task.format_id:
            return "bv*+ba/b"
        fid = task.format_id
        if task.format_has_audio:
            return f"{fid}/bv*+ba/b"
        # A hand-picked video-only format is paired with the best audio.
        return f"{fid}+ba/{fid}/bv*+ba/b"

    def _download(self, task: Task) -> None:
        if task.cancel_requested:
            task.status = "cancelled"
            return

        task.status = "downloading"
        task.started_at = time.time()
        task.add_log(f"开始处理：{task.url}")

        def capture_info(
            info: dict[str, Any], *, incomplete: bool = False
        ) -> None:
            # The output name comes from %(title)s; this hook runs before
            # yt-dlp prepares the filename, so convert in place.
            title = info.get("title")
            if isinstance(title, str) and title:
                info["title"] = to_simplified(title)
            if not task.title and info.get("title"):
                task.title = info["title"]
            try:
                total = info.get("filesize") or info.get("filesize_approx")
                if total and not task.total_bytes:
                    task.total_bytes = int(total)
            except (TypeError, ValueError):
                pass
            return None

        last_progress_log = 0.0
        last_hook_at = {"value": 0.0}

        def progress_hook(d: dict[str, Any]) -> None:
            nonlocal last_progress_log
            if task.cancel_requested:
                raise DownloadCancelled()
            last_hook_at["value"] = time.time()
            info_dict = d.get("info_dict") or {}
            if not task.title and info_dict.get("title"):
                task.title = info_dict["title"]
            status = d.get("status")
            if status == "downloading":
                total = d.get("total_bytes") or d.get("total_bytes_estimate")
                downloaded = d.get("downloaded_bytes") or 0
                task.downloaded_bytes = downloaded
                task.total_bytes = total
                task.percent = min(100.0, downloaded / total * 100) if total else 0.0
                task.speed = d.get("speed")
                task.eta = d.get("eta")
                task.status = "downloading"

                now = time.time()
                if now - last_progress_log >= 2:
                    last_progress_log = now
                    details = []
                    if total:
                        details.append(
                            f"{task.percent:.1f}% "
                            f"({_fmt_bytes(downloaded)}/{_fmt_bytes(total)})"
                        )
                    else:
                        details.append(_fmt_bytes(downloaded))
                    if task.speed:
                        details.append(f"{_fmt_bytes(task.speed)}/s")
                    elapsed = now - (task.started_at or now)
                    details.append(f"已用 {_fmt_elapsed(elapsed)}")
                    if task.eta is not None:
                        details.append(f"ETA {task.eta}s")
                    frag_index = d.get("fragment_index")
                    frag_count = d.get("fragment_count")
                    if frag_index is not None and frag_count:
                        details.append(f"分片 {frag_index}/{frag_count}")
                    task.add_log("[download] " + " · ".join(details))
            elif status == "finished":
                task.percent = 100.0
                task.status = "processing"

        def postprocessor_hook(d: dict[str, Any]) -> None:
            if task.cancel_requested:
                raise DownloadCancelled()
            if d.get("status") == "started":
                task.status = "processing"
                name = d.get("postprocessor") or "ffmpeg"
                task.add_log(f"后处理：{name}")

        temp_dir = DOWNLOAD_DIR / f".tmp-{task.temp_key}"
        resumed = temp_dir.is_dir() and any(
            path.is_file() for path in temp_dir.rglob("*")
        )
        temp_dir.mkdir(parents=True, exist_ok=True)
        if resumed:
            task.add_log("发现未完成的文件，将尝试续传")

        # Temp/resume files stay in the default directory; only the finished
        # file is moved into the user-specified output directory. The name
        # entered in the UI becomes a per-task folder, and the file inside
        # keeps yt-dlp's natural title-based name.
        output_dir = task.output_dir()
        try:
            output_dir.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise RuntimeError(
                f"无法创建下载目录 {output_dir}：{exc}"
            ) from exc

        suffix = _section_suffix(task)
        outtmpl = f"%(title)s [%(id)s]{suffix}.%(ext)s"
        opts: dict[str, Any] = {
            "outtmpl": outtmpl,
            "paths": {"home": str(output_dir), "temp": str(temp_dir)},
            "trim_file_name": 150,
            "noplaylist": True,
            "windowsfilenames": True,
            "retries": 3,
            "quiet": True,
            "noprogress": True,
            "no_warnings": False,
            "verbose": True,
            "logger": TaskLogger(task),
            "match_filter": capture_info,
            "progress_hooks": [progress_hook],
            "postprocessor_hooks": [postprocessor_hook],
        }
        _apply_request_options(
            opts,
            cookies_from_browser=task.cookies_from_browser,
            referer=task.referer,
            user_agent=task.user_agent,
            proxy=task.proxy,
            direct_connection=task.direct_connection,
        )
        if task.concurrent_fragments and task.concurrent_fragments > 1:
            opts["concurrent_fragment_downloads"] = task.concurrent_fragments
        if task.hls_downloader == "native":
            opts["hls_prefer_native"] = True
        elif task.hls_downloader == "ffmpeg":
            opts["hls_prefer_native"] = False

        has_range = task.start_time is not None or task.end_time is not None
        range_start = task.start_time or 0.0
        range_end = task.end_time

        if FFMPEG_LOCATION:
            opts["ffmpeg_location"] = FFMPEG_LOCATION

        if task.audio_only:
            codec = task.audio_format if task.audio_format in AUDIO_FORMATS else "mp3"
            opts["format"] = "bestaudio/best"
            opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": codec,
                    "preferredquality": "192" if codec == "mp3" else "0",
                }
            ]
        else:
            opts["format"] = self._format_selector(task)

        task.add_log(f"格式：{opts.get('format')}")
        if not task.audio_only:
            if task.format_id and not task.format_has_audio:
                task.add_log("所选格式没有音轨，将自动合并最佳音轨")
            elif not task.format_id and not task.quality:
                task.add_log("自动选择最佳视频流 + 最佳音轨")
        task.add_log(f"输出目录：{output_dir}")
        if task.cookies_from_browser:
            task.add_log(f"浏览器 Cookie：{task.cookies_from_browser}")
        if task.referer or task.user_agent:
            task.add_log("已设置自定义请求头（Referer / User-Agent）")
        if task.direct_connection:
            task.add_log("网络：直连（忽略系统/环境代理）")
        elif task.proxy:
            task.add_log(f"代理：{_mask_proxy(task.proxy)}")
        else:
            task.add_log("网络：跟随系统代理")
        if has_range:
            task.add_log(
                f"下载片段：{_fmt_clock(task.start_time or 0)} - "
                f"{_fmt_clock(task.end_time)}"
            )
        if task.concurrent_fragments and task.concurrent_fragments > 1:
            task.add_log(f"并发分片：{task.concurrent_fragments}")
        if task.hls_downloader == "native":
            task.add_log("HLS 下载器：原生（多分片并发）")
        elif task.hls_downloader == "ffmpeg":
            task.add_log("HLS 下载器：ffmpeg（单连接）")

        # yt-dlp's ffmpeg downloader does not report progress through hooks.
        # Watch the temp directory size so the UI still sees live progress.
        stop_ticker = threading.Event()

        def progress_ticker() -> None:
            try:
                last_size = sum(
                    path.stat().st_size
                    for path in temp_dir.rglob("*")
                    if path.is_file()
                )
            except OSError:
                last_size = 0
            last_time = time.monotonic()
            while not stop_ticker.wait(1.0):
                if task.status != "downloading":
                    continue
                if time.time() - last_hook_at["value"] < 2.5:
                    continue
                try:
                    size = sum(
                        path.stat().st_size
                        for path in temp_dir.rglob("*")
                        if path.is_file()
                    )
                except OSError:
                    continue
                now = time.monotonic()
                if size == last_size:
                    last_time = now
                    continue
                if size < last_size:
                    # ffmpeg restarted and truncated the partial file.
                    last_size = size
                    last_time = now
                    continue
                elapsed = max(0.001, now - last_time)
                speed = (size - last_size) / elapsed
                task.downloaded_bytes = size
                task.partial_bytes = size
                total = task.total_bytes
                if total:
                    task.percent = min(100.0, size / total * 100)
                    size_part = (
                        f"{task.percent:.1f}% "
                        f"({_fmt_bytes(size)}/{_fmt_bytes(total)})"
                    )
                else:
                    size_part = _fmt_bytes(size)
                task.add_log(
                    f"[download] {size_part} · {_fmt_bytes(speed)}/s"
                    f" · 已用 {_fmt_elapsed(now - (task.started_at or now))}"
                )
                last_size = size
                last_time = now

        ticker = threading.Thread(
            target=progress_ticker,
            name=f"progress-{task.id}",
            daemon=True,
        )
        ticker.start()

        def run_download(extra_ffmpeg_args: list[str] | None = None) -> str:
            run_opts = opts
            if extra_ffmpeg_args:
                run_opts = dict(opts)
                existing = dict(run_opts.get("external_downloader_args") or {})
                ffmpeg_args = list(existing.get("ffmpeg_i") or [])
                ffmpeg_args.extend(extra_ffmpeg_args)
                existing["ffmpeg_i"] = ffmpeg_args
                run_opts["external_downloader_args"] = existing

            with yt_dlp.YoutubeDL(run_opts) as ydl:
                info = ydl.extract_info(task.url, download=True)
                if not info:
                    raise RuntimeError("下载失败：未获取到视频信息")
                if info.get("_type") == "playlist":
                    entries = [e for e in info.get("entries") or [] if e]
                    if not entries:
                        raise RuntimeError("该链接不包含可下载的视频")
                    info = entries[0]

                task.title = info.get("title") or task.title
                return str(_resolve_output(ydl, info, output_dir))

        succeeded = False
        _download_ctx.task = task
        try:
            if has_range and task.hls_downloader != "ffmpeg":
                try:
                    native_path = _native_partial_download(
                        task, opts, output_dir
                    )
                except Exception as exc:  # noqa: BLE001
                    task.add_log(
                        f"原生片段下载失败，回退 ffmpeg：{exc}",
                        level="warning",
                    )
                    native_path = None
                if native_path:
                    task.filepath = native_path
                    succeeded = True

            if not succeeded:
                if has_range:

                    def _range_cb(
                        info_dict: dict[str, Any], ydl: Any
                    ) -> list[dict[str, Any]]:
                        section: dict[str, Any] = {
                            "start_time": range_start
                        }
                        if range_end is not None:
                            section["end_time"] = range_end
                        return [section]

                    opts["download_ranges"] = _range_cb
                    # Section downloads are only supported by ffmpeg.
                    opts["external_downloader"] = "ffmpeg"
                    task.add_log("回退 ffmpeg 截取片段")

                try:
                    task.filepath = run_download()
                except Exception as exc:  # noqa: BLE001
                    hint = f"{exc}\n" + "\n".join(task._ffmpeg_tail)
                    if "allowed_segment_extensions" in hint:
                        task.add_log(
                            "检测到非常规 HLS 分片扩展名，改用 "
                            "allowed_extensions / extension_picky 重试",
                            level="warning",
                        )
                        task._ffmpeg_tail.clear()
                        task.filepath = run_download(
                            [
                                "-allowed_extensions",
                                "ALL",
                                "-allowed_segment_extensions",
                                "ALL",
                                "-extension_picky",
                                "0",
                            ]
                        )
                    else:
                        raise
                succeeded = True
        finally:
            _download_ctx.task = None
            stop_ticker.set()
            ticker.join(timeout=2)
            partial = partial_file(task)
            keep_partial = not succeeded and partial is not None
            if not keep_partial:
                shutil.rmtree(temp_dir, ignore_errors=True)
                task.has_partial = False
                task.partial_bytes = 0
            else:
                task.has_partial = True
                try:
                    task.partial_bytes = partial.stat().st_size
                except OSError:
                    task.partial_bytes = 0
                task.add_log(
                    "未完成的文件已保留，可播放已下载部分，"
                    "或重新添加相同链接和格式续传",
                    level="warning",
                )

        task.percent = 100.0
        history_store.record(task)
        task.status = "finished"
        task.add_log(f"下载完成：{Path(task.filepath).name}")
