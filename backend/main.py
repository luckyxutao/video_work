"""FastAPI app: parse links, manage download tasks, stream progress over SSE."""

from __future__ import annotations

import asyncio
import ctypes
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, quote, urlparse

import yt_dlp
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from yt_dlp.downloader.external import FFmpegFD
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from downloader import (
    AUDIO_EXTS,
    BASE_DIR,
    DOWNLOAD_DIR,
    FFMPEG_LOCATION,
    TERMINAL_STATUSES,
    TaskManager,
    VIDEO_EXTS,
    build_preview,
    parse_url,
    partial_file,
)
from bookmarks import router as bookmarks_router
from history import history_store
from search_terms import router as search_terms_router
from simplify import to_simplified
from subtitles import (
    DEFAULT_MODEL,
    SUBTITLE_EXTS,
    TERMINAL_STATUSES as SUBTITLE_TERMINAL_STATUSES,
    TARGET_LANGUAGES,
    OllamaError,
    SubtitleError,
    list_models,
    subtitle_jobs,
)

app = FastAPI(title="Video Work API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)

manager = TaskManager()

app.include_router(bookmarks_router)
app.include_router(search_terms_router)


class ParseRequest(BaseModel):
    url: str = Field(min_length=1, max_length=4096)
    cookies_from_browser: str | None = None
    referer: str | None = Field(default=None, max_length=2048)
    user_agent: str | None = Field(default=None, max_length=1024)
    proxy: str | None = Field(default=None, max_length=512)
    direct_connection: bool = True


class CreateTaskRequest(BaseModel):
    url: str = Field(min_length=1, max_length=4096)
    title: str | None = None
    output_name: str | None = Field(default=None, max_length=200)
    download_dir: str | None = Field(default=None, max_length=1024)
    format_id: str | None = None
    format_label: str | None = None
    format_has_audio: bool = False
    audio_only: bool = False
    quality: str | None = None
    audio_format: str | None = None
    cookies_from_browser: str | None = None
    referer: str | None = Field(default=None, max_length=2048)
    user_agent: str | None = Field(default=None, max_length=1024)
    concurrent_fragments: int | None = Field(default=None, ge=1, le=32)
    hls_downloader: str | None = None
    proxy: str | None = Field(default=None, max_length=512)
    direct_connection: bool = True
    start_time: str | None = Field(default=None, max_length=32)
    end_time: str | None = Field(default=None, max_length=32)


ALLOWED_BROWSERS = {
    "chrome",
    "chromium",
    "edge",
    "firefox",
    "brave",
    "opera",
    "vivaldi",
    "whale",
}
QUALITY_PRESETS = {"2160p", "1440p", "1080p", "720p", "480p", "360p"}
AUDIO_FORMATS = {"mp3", "m4a"}
HLS_DOWNLOADERS = {"auto", "native", "ffmpeg"}


def _normalize_browser(value: str | None) -> str | None:
    if not value or value == "none":
        return None
    value = value.strip().lower()
    if value not in ALLOWED_BROWSERS:
        raise HTTPException(status_code=400, detail="不支持的浏览器 Cookie 来源")
    return value


def _normalize_quality(value: str | None) -> str | None:
    if not value:
        return None
    if value not in QUALITY_PRESETS:
        raise HTTPException(status_code=400, detail="不支持的画质预设")
    return value


def _normalize_audio_format(value: str | None) -> str | None:
    if not value:
        return None
    if value not in AUDIO_FORMATS:
        raise HTTPException(status_code=400, detail="不支持的音频格式")
    return value


def _normalize_hls_downloader(value: str | None) -> str | None:
    if not value:
        return None
    value = value.strip().lower()
    if value not in HLS_DOWNLOADERS:
        raise HTTPException(status_code=400, detail="不支持的 HLS 下载器")
    return value


def _header_value(value: str | None) -> str | None:
    if not value:
        return None
    return value.strip() or None


PROXY_SCHEMES = (
    "http://",
    "https://",
    "socks4://",
    "socks4a://",
    "socks5://",
    "socks5h://",
)


def _normalize_proxy(value: str | None) -> str | None:
    if not value:
        return None
    value = value.strip()
    if not value:
        return None
    if not value.lower().startswith(PROXY_SCHEMES):
        raise HTTPException(
            status_code=400,
            detail="代理地址需以 http://、https:// 或 socks5:// 开头",
        )
    return value


def _parse_time(value: str | None) -> float | None:
    if not value:
        return None
    text = value.strip()
    if not text:
        return None
    parts = text.split(":")
    if len(parts) > 3:
        raise HTTPException(
            status_code=400, detail="时间格式应为 HH:MM:SS 或 MM:SS"
        )
    try:
        numbers = [float(part) for part in parts]
    except ValueError:
        raise HTTPException(
            status_code=400, detail="时间格式应为 HH:MM:SS 或 MM:SS"
        )
    seconds = 0.0
    for number in numbers:
        seconds = seconds * 60 + number
    if seconds < 0:
        raise HTTPException(status_code=400, detail="时间不能为负数")
    return seconds


def _normalize_range(
    start_value: str | None, end_value: str | None
) -> tuple[float | None, float | None]:
    start = _parse_time(start_value)
    end = _parse_time(end_value)
    if start is not None and end is not None and end <= start:
        raise HTTPException(status_code=400, detail="结束时间必须晚于开始时间")
    return start, end


SEGMENT_SUFFIXES = (".ts", ".m4s", ".cmfv", ".cmfa")


def _segment_url_message(url: str) -> str | None:
    """Explain why a single HLS/DASH segment cannot be parsed as a video."""
    if not urlparse(url).path.lower().endswith(SEGMENT_SUFFIXES):
        return None
    return (
        "这个链接是单独的视频分片（如 .ts），不是 m3u8 播放列表。"
        "完整视频由清单里的多个分片组成，单个分片无法还原整段视频。\n"
        "请打开浏览器开发者工具的 Network 面板，按 m3u8（DASH 站点为 mpd）过滤，"
        "复制完整清单链接（含 sk/se 等查询参数）；或直接粘贴视频页面链接。"
    )


def _expired_url_message(url: str) -> str | None:
    """Detect expired signed m3u8/MPD URLs before wasting a request."""
    parsed = urlparse(url)
    if not parsed.path.lower().endswith((".m3u8", ".mpd")):
        return None
    params = parse_qs(parsed.query)
    for key in ("se", "expires", "expire", "expiry", "deadline"):
        for raw in params.get(key, []):
            if not raw.isdigit():
                continue
            value = int(raw)
            if len(raw) == 13:
                value //= 1000
            if not 1_000_000_000 <= value <= 10_000_000_000:
                continue
            if value < time.time():
                when = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(value))
                return f"链接签名已于 {when} 过期，请重新从页面复制最新的 m3u8 链接。"
    return None


def _parse_failure_detail(exc: Exception) -> str:
    detail = f"解析失败：{exc}"
    message = str(exc)
    lowered = message.lower()
    if "410" in message or "gone" in lowered:
        detail += (
            "\n提示：服务器返回 410 Gone，通常表示链接已失效、被一次性使用，"
            "或请求头/会话不匹配。请重新从页面复制最新的 m3u8 链接；"
            "如果浏览器能正常打开，请在高级选项填写页面 Referer、浏览器 "
            "User-Agent，或读取浏览器 Cookie 后重试。"
        )
    elif "403" in message or "forbidden" in lowered:
        detail += (
            "\n提示：服务器拒绝访问（403），请尝试填写页面 Referer、"
            "浏览器 User-Agent，或读取浏览器 Cookie。"
        )
    elif "timed out" in lowered or "timeout" in lowered:
        detail += "\n提示：连接超时；如需代理，请关闭「直连」并填写代理。"
    return detail


def _check_url(url: str) -> str:
    url = url.strip()
    if not url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="请输入有效的 http(s) 链接")
    return url


def _ffmpeg_path() -> str | None:
    return FFMPEG_LOCATION


_INVALID_FILENAME_CHARS = re.compile(r'[\x00-\x1f\x7f<>:"/\\|?*]')


def _safe_filename(requested: str | None, fallback: str) -> str:
    """Keep a client-supplied name as a single, filesystem-safe component."""
    fallback_name = Path(fallback).name or "download"
    if not requested or not requested.strip():
        return fallback_name

    name = requested.strip().replace("\\", "/").rsplit("/", 1)[-1]
    name = _INVALID_FILENAME_CHARS.sub("_", name).strip(" .")
    name = to_simplified(name)
    if not name:
        return fallback_name

    fallback_suffix = Path(fallback_name).suffix
    if not Path(name).suffix and fallback_suffix:
        name += fallback_suffix

    if len(name) > 180:
        suffix = Path(name).suffix
        name = name[: 180 - len(suffix)].rstrip(" .") + suffix
    return name


def _normalize_download_dir(value: str | None) -> str | None:
    """Validate a user-supplied output directory (absolute path, writable)."""
    if not value or not value.strip():
        return None
    # Tolerate paths pasted with surrounding quotes ("E:\Videos").
    raw = value.strip().strip('"').strip("'").strip()
    if not raw:
        return None
    path = Path(raw).expanduser()
    if not path.is_absolute():
        raise HTTPException(
            status_code=400,
            detail="下载目录请填写绝对路径，例如 E:\\Videos 或 /home/user/Videos",
        )
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f"无法创建下载目录：{exc}")
    if not path.is_dir():
        raise HTTPException(status_code=400, detail="下载目录不是文件夹")
    if not os.access(path, os.W_OK):
        raise HTTPException(status_code=400, detail="下载目录不可写")
    return str(path.resolve())


def _clean_output_name(value: str | None) -> str | None:
    """Sanitize the user-supplied name (used as the per-task folder)."""
    if not value:
        return None
    name = value.strip().replace("\\", "/").rsplit("/", 1)[-1]
    name = _INVALID_FILENAME_CHARS.sub("_", name).strip(" .")
    name = to_simplified(name)
    # The real extension comes from yt-dlp's %(ext)s, so don't double it up.
    if Path(name).stem and Path(name).suffix.lower() in (VIDEO_EXTS | AUDIO_EXTS):
        name = Path(name).stem.strip(" .")
    if not name:
        return None
    return name[:160].rstrip(" .")


@app.get("/api/health")
def health() -> dict[str, Any]:
    ffmpeg = _ffmpeg_path()
    return {
        "ok": True,
        "app_version": "2026-11-17-native-partial",
        "yt_dlp": yt_dlp.version.__version__,
        "ffmpeg": ffmpeg is not None,
        "ffmpeg_path": ffmpeg,
        "ffmpeg_fd": FFmpegFD.available(),
        "download_dir": str(DOWNLOAD_DIR),
        "max_concurrency": manager.max_workers,
        "python": sys.version.split()[0],
    }


@app.post("/api/parse")
async def parse(request: ParseRequest) -> dict[str, Any]:
    raw_url = request.url.strip()
    # Check before scheme validation so a bare segment path gets a clear hint.
    segment_message = _segment_url_message(raw_url)
    if segment_message:
        raise HTTPException(status_code=400, detail=segment_message)
    url = _check_url(raw_url)
    expired_message = _expired_url_message(url)
    if expired_message:
        raise HTTPException(status_code=400, detail=expired_message)
    try:
        return await asyncio.wait_for(
            asyncio.to_thread(
                parse_url,
                url,
                cookies_from_browser=_normalize_browser(
                    request.cookies_from_browser
                ),
                referer=_header_value(request.referer),
                user_agent=_header_value(request.user_agent),
                proxy=_normalize_proxy(request.proxy),
                direct_connection=request.direct_connection,
            ),
            timeout=90,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="解析超时，请检查网络或稍后重试")
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=_parse_failure_detail(exc))


@app.post("/api/tasks", status_code=201)
def create_task(request: CreateTaskRequest) -> dict[str, Any]:
    url = _check_url(request.url)
    range_start, range_end = _normalize_range(
        request.start_time, request.end_time
    )
    try:
        task = manager.create(
            url=url,
            title=request.title,
            output_name=_clean_output_name(request.output_name),
            download_dir=_normalize_download_dir(request.download_dir),
            format_id=request.format_id,
            format_label=request.format_label,
            format_has_audio=request.format_has_audio,
            audio_only=request.audio_only,
            quality=_normalize_quality(request.quality),
            audio_format=_normalize_audio_format(request.audio_format),
            cookies_from_browser=_normalize_browser(
                request.cookies_from_browser
            ),
            referer=_header_value(request.referer),
            user_agent=_header_value(request.user_agent),
            concurrent_fragments=request.concurrent_fragments,
            hls_downloader=_normalize_hls_downloader(request.hls_downloader),
            proxy=_normalize_proxy(request.proxy),
            direct_connection=request.direct_connection,
            start_time=range_start,
            end_time=range_end,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return task.snapshot()


@app.get("/api/tasks")
def list_tasks() -> list[dict[str, Any]]:
    return manager.list()


@app.post("/api/tasks/{task_id}/retry", status_code=201)
def retry_task(task_id: str) -> dict[str, Any]:
    try:
        task = manager.retry(task_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="任务不存在")
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return task.snapshot()


@app.get("/api/tasks/{task_id}")
def get_task(task_id: str) -> dict[str, Any]:
    task = manager.get(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    return task.snapshot()


@app.delete("/api/tasks/{task_id}")
def cancel_task(
    task_id: str,
    purge: bool = False,
    delete_files: bool = True,
) -> dict[str, bool]:
    if purge:
        try:
            removed = manager.remove(task_id, delete_files=delete_files)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        if not removed:
            raise HTTPException(status_code=404, detail="任务不存在")
        return {"ok": True}
    if not manager.cancel(task_id):
        raise HTTPException(status_code=404, detail="任务不存在或已结束")
    return {"ok": True}


@app.get("/api/tasks/{task_id}/events")
async def task_events(task_id: str) -> StreamingResponse:
    task = manager.get(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")

    async def event_stream():
        last: dict[str, Any] | None = None
        while True:
            snap = task.snapshot()
            if snap != last:
                yield f"data: {json.dumps(snap, ensure_ascii=False)}\n\n"
                last = snap
            if snap["status"] in TERMINAL_STATUSES:
                break
            await asyncio.sleep(0.25)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


def _raise_explorer_window(path: Path) -> None:
    """Best-effort: bring the Explorer window showing *path* to the front.

    uvicorn runs as a background process, so Windows' foreground lock keeps
    the window launched by os.startfile() behind the browser. Attaching to the
    foreground thread lets SetForegroundWindow() bypass the lock.
    """
    try:
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        user32.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
        user32.FindWindowW.restype = wintypes.HWND
        user32.GetForegroundWindow.restype = wintypes.HWND
        user32.GetWindowThreadProcessId.argtypes = [
            wintypes.HWND,
            ctypes.POINTER(wintypes.DWORD),
        ]
        user32.GetWindowThreadProcessId.restype = wintypes.DWORD
        user32.AttachThreadInput.argtypes = [
            wintypes.DWORD,
            wintypes.DWORD,
            wintypes.BOOL,
        ]
        user32.AttachThreadInput.restype = wintypes.BOOL
        user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
        user32.ShowWindow.restype = wintypes.BOOL
        user32.SetForegroundWindow.argtypes = [wintypes.HWND]
        user32.SetForegroundWindow.restype = wintypes.BOOL
        kernel32.GetCurrentThreadId.restype = wintypes.DWORD

        # Explorer titles the window with the folder name, or with the full
        # path when "Display the full path in the title bar" is enabled.
        titles = [path.name or str(path)]
        try:
            titles.append(str(path.resolve()))
        except OSError:
            pass
        deadline = time.time() + 1.5
        hwnd = None
        while time.time() < deadline:
            for title in titles:
                hwnd = user32.FindWindowW("CabinetWClass", title)
                if hwnd:
                    break
            if hwnd:
                break
            time.sleep(0.05)
        if not hwnd:
            return
        foreground = user32.GetForegroundWindow()
        foreground_thread = (
            user32.GetWindowThreadProcessId(foreground, None) if foreground else 0
        )
        current_thread = kernel32.GetCurrentThreadId()
        attached = False
        if foreground_thread and foreground_thread != current_thread:
            attached = bool(
                user32.AttachThreadInput(current_thread, foreground_thread, True)
            )
        try:
            user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            user32.SetForegroundWindow(hwnd)
        finally:
            if attached:
                user32.AttachThreadInput(
                    current_thread, foreground_thread, False
                )
    except (AttributeError, OSError):
        pass


def _open_directory(path: Path) -> None:
    if os.name == "nt":
        # A synthetic Alt tap counts as user input and nudges Windows to let
        # the launched Explorer window take the foreground; then explicitly
        # raise it once the window exists.
        try:
            user32 = ctypes.windll.user32  # type: ignore[attr-defined]
            user32.keybd_event(0x12, 0, 0, 0)  # VK_MENU (Alt) down
            user32.keybd_event(0x12, 0, 0x0002, 0)  # VK_MENU up
        except (AttributeError, OSError):
            pass
        os.startfile(str(path))  # type: ignore[attr-defined]
        _raise_explorer_window(path)
    elif sys.platform == "darwin":
        subprocess.Popen(
            ["open", str(path)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        subprocess.Popen(
            ["xdg-open", str(path)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )


@app.post("/api/tasks/{task_id}/open-folder")
def open_task_folder(task_id: str) -> dict[str, Any]:
    """Open the task's download directory in the system file manager."""
    task = manager.get(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")

    if task.filepath:
        directory = Path(task.filepath).parent
    else:
        directory = task.output_dir()

    if not directory.is_dir():
        raise HTTPException(status_code=404, detail="下载目录不存在")
    try:
        _open_directory(directory)
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f"无法打开下载目录：{exc}")
    return {"ok": True, "directory": str(directory)}


@app.get("/api/history")
def list_history(url: str | None = None) -> dict[str, Any]:
    """Download records, optionally filtered by the exact task URL."""
    return {"records": history_store.list(url)}


@app.delete("/api/history/{record_id}")
def remove_history(record_id: str) -> dict[str, Any]:
    if not history_store.remove(record_id):
        raise HTTPException(status_code=404, detail="记录不存在")
    return {"ok": True}


@app.post("/api/history/{record_id}/open-folder")
def open_history_folder(record_id: str) -> dict[str, Any]:
    record = history_store.get(record_id)
    if not record:
        raise HTTPException(status_code=404, detail="记录不存在")
    raw_dir = record.get("save_dir")
    if not raw_dir and record.get("filepath"):
        raw_dir = str(Path(record["filepath"]).parent)
    if not raw_dir:
        raise HTTPException(status_code=404, detail="下载目录不存在")
    directory = Path(raw_dir)
    if not directory.is_dir():
        raise HTTPException(status_code=404, detail="下载目录不存在")
    try:
        _open_directory(directory)
    except OSError as exc:
        raise HTTPException(status_code=400, detail=f"无法打开下载目录：{exc}")
    return {"ok": True, "directory": str(directory)}


@app.get("/api/tasks/{task_id}/file")
def download_file(task_id: str, filename: str | None = None) -> FileResponse:
    task = manager.get(task_id)
    if not task or not task.filepath:
        raise HTTPException(status_code=404, detail="文件不存在")
    path = Path(task.filepath)
    if not path.is_file():
        raise HTTPException(status_code=404, detail="文件不存在或已被移动")
    return FileResponse(path, filename=_safe_filename(filename, path.name))


@app.get("/api/tasks/{task_id}/preview.mp4")
async def task_preview(task_id: str) -> FileResponse:
    task = manager.get(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    try:
        path = await asyncio.wait_for(
            asyncio.to_thread(build_preview, task), timeout=300
        )
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="没有已下载的部分文件")
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="生成播放文件超时")
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"生成播放文件失败：{exc}")
    return FileResponse(path, media_type="video/mp4")


@app.get("/api/tasks/{task_id}/partial")
def task_partial(task_id: str, filename: str | None = None) -> FileResponse:
    task = manager.get(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    path = partial_file(task)
    if path is None or path.stat().st_size == 0:
        raise HTTPException(status_code=404, detail="没有已下载的部分文件")
    return FileResponse(
        path,
        filename=_safe_filename(filename, path.name),
        media_type="application/octet-stream",
    )


MAX_SUBTITLE_BYTES = 5 * 1024 * 1024


def _attachment_header(filename: str) -> str:
    fallback = re.sub(r'[^\x20-\x7e]', "_", filename).replace('"', "_")
    return (
        f'attachment; filename="{fallback}"; '
        f"filename*=UTF-8''{quote(filename)}"
    )


def _upload_filename(raw: str | None) -> str:
    name = (raw or "subtitle.srt").replace("\\", "/").rsplit("/", 1)[-1]
    return name.strip() or "subtitle.srt"


@app.get("/api/subtitles/models")
def subtitle_models() -> dict[str, Any]:
    try:
        models = list_models()
    except OllamaError as exc:
        raise HTTPException(status_code=503, detail=str(exc))
    return {"models": models, "default": DEFAULT_MODEL}


@app.post("/api/subtitles/jobs", status_code=201)
async def create_subtitle_job(
    file: UploadFile = File(...),
    model: str = Form(DEFAULT_MODEL),
    target_language: str = Form("zh-CN"),
    bilingual: bool = Form(False),
) -> dict[str, Any]:
    filename = _upload_filename(file.filename)
    if Path(filename).suffix.lower() not in SUBTITLE_EXTS:
        raise HTTPException(
            status_code=400, detail="仅支持 SRT、VTT、ASS、SSA 字幕文件"
        )
    model = model.strip()
    if not model:
        raise HTTPException(status_code=400, detail="请填写 Ollama 模型名称")
    if target_language not in TARGET_LANGUAGES:
        raise HTTPException(status_code=400, detail="不支持的目标语言")

    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="字幕文件是空的")
    if len(data) > MAX_SUBTITLE_BYTES:
        raise HTTPException(status_code=413, detail="字幕文件过大（上限 5 MB）")

    try:
        job = subtitle_jobs.create(
            data=data,
            filename=filename,
            model=model,
            target_language=target_language,
            bilingual=bilingual,
        )
    except SubtitleError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return job.snapshot()


@app.get("/api/subtitles/jobs/{job_id}")
def get_subtitle_job(job_id: str) -> dict[str, Any]:
    job = subtitle_jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="翻译任务不存在")
    return job.snapshot()


@app.get("/api/subtitles/jobs/{job_id}/events")
async def subtitle_job_events(job_id: str) -> StreamingResponse:
    job = subtitle_jobs.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="翻译任务不存在")

    async def event_stream():
        last: dict[str, Any] | None = None
        while True:
            snap = job.snapshot()
            if snap != last:
                yield f"data: {json.dumps(snap, ensure_ascii=False)}\n\n"
                last = snap
            if snap["status"] in SUBTITLE_TERMINAL_STATUSES:
                break
            await asyncio.sleep(0.25)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.delete("/api/subtitles/jobs/{job_id}")
def cancel_subtitle_job(job_id: str, purge: bool = False) -> dict[str, bool]:
    if purge:
        if not subtitle_jobs.remove(job_id):
            raise HTTPException(status_code=404, detail="翻译任务不存在")
        return {"ok": True}
    if not subtitle_jobs.cancel(job_id):
        raise HTTPException(status_code=404, detail="翻译任务不存在或已结束")
    return {"ok": True}


@app.get("/api/subtitles/jobs/{job_id}/file")
def download_subtitle_job(job_id: str) -> Response:
    job = subtitle_jobs.get(job_id)
    if job is None or job.result is None or job.status != "finished":
        raise HTTPException(status_code=404, detail="翻译结果不存在或尚未完成")
    filename = job.result_filename or "subtitle.srt"
    return Response(
        content=job.result,
        media_type="application/x-subrip; charset=utf-8",
        headers={"Content-Disposition": _attachment_header(filename)},
    )


# Serve the built frontend (single-process production mode).
WEB_DIST = BASE_DIR.parent / "frontend" / "dist"
if WEB_DIST.is_dir():
    app.mount("/", StaticFiles(directory=WEB_DIST, html=True), name="web")
