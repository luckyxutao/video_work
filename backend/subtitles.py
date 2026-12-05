"""Parse subtitle files and translate them with a local Ollama model.

Supported inputs are SRT, WebVTT, and ASS/SSA (converted to SRT with ffmpeg);
the translated output is always a UTF-8 SRT file so players such as PotPlayer
can load it directly.
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import httpx

from downloader import FFMPEG_LOCATION

OLLAMA_URL = os.environ.get(
    "VIDEO_WORK_OLLAMA_URL", "http://127.0.0.1:11434"
).rstrip("/")
DEFAULT_MODEL = os.environ.get("VIDEO_WORK_TRANSLATE_MODEL", "hy-mt3:1.8b")

TARGET_LANGUAGES: dict[str, str] = {
    "zh-CN": "Simplified Chinese",
    "zh-TW": "Traditional Chinese",
    "en": "English",
    "ja": "Japanese",
    "ko": "Korean",
}

SUBTITLE_EXTS = {".srt", ".vtt", ".ass", ".ssa"}
MAX_CUES = 5000
BATCH_SIZE = 12
BATCH_CHAR_LIMIT = 1600
OLLAMA_TIMEOUT = 300.0

TERMINAL_STATUSES = {"finished", "error", "cancelled"}


class SubtitleError(Exception):
    """A user-facing problem with the uploaded subtitle file."""


class OllamaError(Exception):
    """A user-facing problem while talking to Ollama."""


class TranslationCancelled(Exception):
    """Raised inside the worker when the user cancels the job."""


@dataclass
class Cue:
    start: int  # milliseconds
    end: int
    text: str


# --- parsing ---------------------------------------------------------------

_TIME = r"(?:(\d{1,2}):)?(\d{1,2}):(\d{2})[.,](\d{1,3})"
_TIMING_RE = re.compile(rf"^\s*{_TIME}\s*-->\s*{_TIME}(?:\s+.*)?$")
_INDEXED_LINE_RE = re.compile(r"^\s*(\d{1,4})\s*[|｜]\s*(.*)$")
# Some small models answer "1. text" instead of "1|text".
_FALLBACK_INDEXED_LINE_RE = re.compile(r"^\s*(\d{1,4})\s*[.:：、]\s*(.*)$")
_TAG_RE = re.compile(r"<[^>]+>|\{\\[^}]*\}")


def _decode_bytes(data: bytes) -> str:
    """Decode a subtitle file, tolerating the encodings subtitle files use."""
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", errors="replace")
    for encoding in ("utf-8-sig", "gb18030", "big5"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def _parse_timestamp(hours: str | None, minutes: str, seconds: str, frac: str) -> int:
    total_seconds = (int(hours or 0) * 60 + int(minutes)) * 60 + int(seconds)
    return total_seconds * 1000 + int(frac.ljust(3, "0"))


def _parse_cues(text: str) -> list[Cue]:
    cues: list[Cue] = []
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("﻿")
    for block in re.split(r"\n[ \t]*\n", normalized):
        lines = block.split("\n")
        if not lines:
            continue
        if lines[0].strip().upper().startswith(("WEBVTT", "NOTE", "STYLE", "REGION")):
            continue
        timing_index = next(
            (i for i, line in enumerate(lines) if _TIMING_RE.match(line)), None
        )
        if timing_index is None:
            continue
        match = _TIMING_RE.match(lines[timing_index])
        assert match is not None
        start = _parse_timestamp(*match.groups()[:4])
        end = _parse_timestamp(*match.groups()[4:])
        body = "\n".join(lines[timing_index + 1 :]).strip()
        if not body:
            continue
        cues.append(Cue(start=start, end=end, text=body))
    return cues


def _convert_ass_to_srt(data: bytes, filename: str) -> str:
    if not FFMPEG_LOCATION:
        raise SubtitleError(
            "处理 ASS/SSA 字幕需要 ffmpeg，请先安装 ffmpeg 或配置便携版后重启后端"
        )
    suffix = Path(filename).suffix.lower() or ".ass"
    with tempfile.TemporaryDirectory(prefix="video-work-sub-") as tmp:
        source = Path(tmp) / f"input{suffix}"
        target = Path(tmp) / "output.srt"
        source.write_bytes(data)
        try:
            result = subprocess.run(
                [
                    FFMPEG_LOCATION,
                    "-y",
                    "-v",
                    "error",
                    "-i",
                    str(source),
                    str(target),
                ],
                capture_output=True,
                timeout=60,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise SubtitleError(f"ASS 字幕转换失败：{exc}") from exc
        if result.returncode != 0 or not target.is_file():
            detail = result.stderr.decode("utf-8", errors="replace").strip()
            raise SubtitleError(f"ASS 字幕转换失败：{detail[:300] or '未知错误'}")
        return _decode_bytes(target.read_bytes())


def parse_subtitle(data: bytes, filename: str) -> list[Cue]:
    suffix = Path(filename).suffix.lower()
    if suffix not in SUBTITLE_EXTS:
        raise SubtitleError("仅支持 SRT、VTT、ASS、SSA 字幕文件")
    if suffix in (".ass", ".ssa"):
        text = _convert_ass_to_srt(data, filename)
    else:
        text = _decode_bytes(data)
    cues = _parse_cues(text)
    if not cues:
        raise SubtitleError("没有解析到字幕条目，请确认文件格式和内容")
    if len(cues) > MAX_CUES:
        raise SubtitleError(
            f"字幕条目过多（{len(cues)} 条，上限 {MAX_CUES} 条），请拆分后再翻译"
        )
    return cues


def _format_timestamp(milliseconds: int) -> str:
    hours, rest = divmod(max(0, milliseconds), 3_600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, millis = divmod(rest, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d},{millis:03d}"


def format_srt(cues: list[Cue], translations: list[str], bilingual: bool) -> str:
    blocks: list[str] = []
    for index, (cue, translated) in enumerate(zip(cues, translations), 1):
        body = translated.strip() or cue.text.strip()
        if bilingual:
            body = f"{cue.text.strip()}\n{body}"
        blocks.append(
            f"{index}\n"
            f"{_format_timestamp(cue.start)} --> {_format_timestamp(cue.end)}\n"
            f"{body}\n"
        )
    return "\n".join(blocks)


# --- Ollama ----------------------------------------------------------------


def list_models() -> list[str]:
    try:
        response = httpx.get(f"{OLLAMA_URL}/api/tags", timeout=5.0)
        response.raise_for_status()
    except httpx.TimeoutException as exc:
        raise OllamaError("连接 Ollama 超时，请确认 ollama serve 正在运行") from exc
    except httpx.HTTPError as exc:
        raise OllamaError(f"无法连接 Ollama（{OLLAMA_URL}）：{exc}") from exc
    models = response.json().get("models", [])
    return sorted(
        {entry.get("name") for entry in models if entry.get("name")}
    )


def _chat(
    model: str, messages: list[dict[str, str]], temperature: float
) -> str:
    payload = {
        "model": model,
        "messages": messages,
        "stream": False,
        "keep_alive": "30m",
        "options": {"temperature": temperature},
    }
    try:
        response = httpx.post(
            f"{OLLAMA_URL}/api/chat", json=payload, timeout=OLLAMA_TIMEOUT
        )
        response.raise_for_status()
    except httpx.TimeoutException as exc:
        raise OllamaError(
            "Ollama 响应超时，请尝试更小的模型或降低字幕批量"
        ) from exc
    except httpx.HTTPStatusError as exc:
        detail = ""
        try:
            body = exc.response.json()
            detail = str(body.get("error") or "")
        except ValueError:
            detail = exc.response.text
        raise OllamaError(f"Ollama 调用失败：{detail or exc}") from exc
    except httpx.HTTPError as exc:
        raise OllamaError(f"无法连接 Ollama（{OLLAMA_URL}）：{exc}") from exc

    try:
        content = response.json().get("message", {}).get("content", "")
    except ValueError as exc:
        raise OllamaError("Ollama 返回了无法解析的结果") from exc
    if not isinstance(content, str) or not content.strip():
        raise OllamaError("Ollama 返回了空结果")
    return content


def _clean_text(text: str) -> str:
    text = _TAG_RE.sub("", text)
    return re.sub(r"\s+", " ", text).strip()


def _batch_messages(
    numbered: list[tuple[int, str]], target: str
) -> list[dict[str, str]]:
    lines = "\n".join(f"{index}|{text}" for index, text in numbered)
    system = (
        "You are a professional subtitle translator. Translate every numbered "
        f"subtitle line into {target}. Keep each translation natural, concise, "
        "and suitable for on-screen subtitles. Return exactly one output line "
        "per input line, in the same order, using the format 'number|translation'. "
        "Never merge, split, skip, reorder, or add lines. Do not include "
        "explanations, notes, or the original text."
    )
    user = (
        f"Translate the following segment into {target}, without additional "
        f"explanation.\n\n{lines}"
    )
    return [
        {"role": "system", "content": system},
        {"role": "user", "content": user},
    ]


def _single_messages(text: str, target: str) -> list[dict[str, str]]:
    return [
        {
            "role": "user",
            "content": (
                f"Translate the following segment into {target}, without "
                f"additional explanation.\n\n{text}"
            ),
        }
    ]


def _parse_numbered(content: str) -> dict[int, str]:
    text = content.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[^\n]*\n?", "", text)
        text = re.sub(r"\n?```\s*$", "", text)
    parsed: dict[int, str] = {}
    has_pipe = any(_INDEXED_LINE_RE.match(line) for line in text.splitlines())
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        match = _INDEXED_LINE_RE.match(line)
        if not match and not has_pipe:
            match = _FALLBACK_INDEXED_LINE_RE.match(line)
        if not match:
            continue
        translation = match.group(2).strip().strip('"“”').strip()
        if translation:
            parsed[int(match.group(1))] = translation
    return parsed


def _make_batches(texts: list[str]) -> list[list[int]]:
    batches: list[list[int]] = []
    current: list[int] = []
    chars = 0
    for index, text in enumerate(texts, 1):
        length = len(text)
        if current and (
            len(current) >= BATCH_SIZE or chars + length > BATCH_CHAR_LIMIT
        ):
            batches.append(current)
            current = []
            chars = 0
        current.append(index)
        chars += length
    if current:
        batches.append(current)
    return batches


def translate_cues(
    cues: list[Cue],
    *,
    model: str,
    target_language: str,
    progress: Callable[[int], None],
    cancelled: threading.Event,
) -> tuple[list[str], int]:
    """Translate cues in batches, falling back to one-by-one for dropped lines."""
    target = TARGET_LANGUAGES.get(target_language)
    if target is None:
        raise SubtitleError("不支持的目标语言")

    source = [_clean_text(cue.text) for cue in cues]
    translations = list(source)
    failed = 0
    done = 0

    for batch in _make_batches(source):
        if cancelled.is_set():
            raise TranslationCancelled()
        numbered = [(index, source[index - 1]) for index in batch]
        parsed = _parse_numbered(_chat(model, _batch_messages(numbered, target), 0.2))

        for index in batch:
            value = parsed.get(index, "").strip()
            if value:
                translations[index - 1] = value
                done += 1
            else:
                # Small models occasionally drop a line from a batch; translate
                # it alone so one miss does not lose the rest of the batch.
                if cancelled.is_set():
                    raise TranslationCancelled()
                try:
                    value = _chat(
                        model, _single_messages(source[index - 1], target), 0.1
                    ).strip()
                except OllamaError:
                    raise
                if value:
                    translations[index - 1] = value
                else:
                    failed += 1
                done += 1
        progress(done)

    return translations, failed


# --- jobs ------------------------------------------------------------------


def build_result_filename(
    filename: str, target_language: str, bilingual: bool
) -> str:
    stem = Path(filename).stem or "subtitle"
    suffix = f".{target_language}"
    if bilingual:
        suffix += ".bilingual"
    return f"{stem}{suffix}.srt"


@dataclass
class SubtitleJob:
    id: str
    filename: str
    model: str
    target_language: str
    bilingual: bool
    cues: list[Cue]
    status: str = "queued"
    translated: int = 0
    error: str | None = None
    warning: str | None = None
    result: bytes | None = None
    result_filename: str | None = None
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    cancel_event: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)

    @property
    def total(self) -> int:
        return len(self.cues)

    def snapshot(self) -> dict[str, Any]:
        with self.lock:
            percent = round(self.translated / self.total * 100, 1) if self.total else 0.0
            return {
                "id": self.id,
                "filename": self.filename,
                "status": self.status,
                "model": self.model,
                "target_language": self.target_language,
                "bilingual": self.bilingual,
                "total": self.total,
                "translated": self.translated,
                "percent": percent,
                "error": self.error,
                "warning": self.warning,
                "result_filename": self.result_filename,
                "created_at": self.created_at,
                "finished_at": self.finished_at,
            }


class SubtitleJobManager:
    def __init__(self) -> None:
        self._jobs: dict[str, SubtitleJob] = {}
        self._lock = threading.Lock()

    def create(
        self,
        *,
        data: bytes,
        filename: str,
        model: str,
        target_language: str,
        bilingual: bool,
    ) -> SubtitleJob:
        cues = parse_subtitle(data, filename)
        job = SubtitleJob(
            id=uuid.uuid4().hex,
            filename=filename,
            model=model,
            target_language=target_language,
            bilingual=bilingual,
            cues=cues,
        )
        with self._lock:
            self._jobs[job.id] = job
        threading.Thread(target=self._run, args=(job,), daemon=True).start()
        return job

    def get(self, job_id: str) -> SubtitleJob | None:
        with self._lock:
            return self._jobs.get(job_id)

    def cancel(self, job_id: str) -> bool:
        job = self.get(job_id)
        if job is None:
            return False
        if job.status in TERMINAL_STATUSES:
            return False
        job.cancel_event.set()
        return True

    def remove(self, job_id: str) -> bool:
        with self._lock:
            job = self._jobs.pop(job_id, None)
        if job is None:
            return False
        job.cancel_event.set()
        return True

    def _run(self, job: SubtitleJob) -> None:
        with job.lock:
            job.status = "translating"
        try:
            translations, failed = translate_cues(
                job.cues,
                model=job.model,
                target_language=job.target_language,
                progress=lambda done: self._set_progress(job, done),
                cancelled=job.cancel_event,
            )
            payload = format_srt(
                job.cues, translations, job.bilingual
            ).encode("utf-8-sig")
            result_filename = build_result_filename(
                job.filename, job.target_language, job.bilingual
            )
            with job.lock:
                job.result = payload
                job.result_filename = result_filename
                job.translated = job.total
                if failed:
                    job.warning = f"{failed} 条字幕翻译失败，已保留原文"
                job.status = "finished"
                job.finished_at = time.time()
        except TranslationCancelled:
            with job.lock:
                job.status = "cancelled"
                job.finished_at = time.time()
        except (SubtitleError, OllamaError) as exc:
            with job.lock:
                job.status = "error"
                job.error = str(exc)
                job.finished_at = time.time()
        except Exception as exc:  # noqa: BLE001
            with job.lock:
                job.status = "error"
                job.error = f"翻译失败：{exc}"
                job.finished_at = time.time()

    @staticmethod
    def _set_progress(job: SubtitleJob, done: int) -> None:
        with job.lock:
            job.translated = min(done, job.total)


subtitle_jobs = SubtitleJobManager()
