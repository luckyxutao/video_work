import type {
  Health,
  HistoryRecord,
  SubtitleJobSnapshot,
  TaskSnapshot,
  VideoInfo,
} from "@/types"

export interface RequestOptions {
  cookies_from_browser?: string
  referer?: string
  user_agent?: string
  proxy?: string
  direct_connection?: boolean
}

export interface SubtitleModelsResponse {
  models: string[]
  default: string
}

export interface CreateSubtitleJobPayload {
  file: File
  model: string
  target_language: string
  bilingual: boolean
}

export interface CreateTaskPayload extends RequestOptions {
  url: string
  title?: string
  output_name?: string
  download_dir?: string
  format_id?: string
  format_label?: string
  format_has_audio?: boolean
  audio_only?: boolean
  quality?: string
  audio_format?: string
  concurrent_fragments?: number
  hls_downloader?: string
  start_time?: string
  end_time?: string
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    let message = `请求失败（${response.status}）`
    try {
      const data = (await response.json()) as { detail?: unknown }
      if (typeof data.detail === "string") message = data.detail
    } catch {
      // Non-JSON error body, keep the default message.
    }
    throw new Error(message)
  }
  return response.json() as Promise<T>
}

export const api = {
  health: () => request<Health>("/api/health"),
  parse: (url: string, options: RequestOptions = {}) =>
    request<VideoInfo>("/api/parse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, ...options }),
    }),
  listTasks: () => request<TaskSnapshot[]>("/api/tasks"),
  createTask: (payload: CreateTaskPayload) =>
    request<TaskSnapshot>("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  cancelTask: (id: string) =>
    request<{ ok: boolean }>(`/api/tasks/${id}`, { method: "DELETE" }),
  removeTask: (id: string) =>
    request<{ ok: boolean }>(
      `/api/tasks/${id}?purge=true&delete_files=true`,
      { method: "DELETE" },
    ),
  retryTask: (id: string) =>
    request<TaskSnapshot>(`/api/tasks/${id}/retry`, { method: "POST" }),
  openTaskFolder: (id: string) =>
    request<{ ok: boolean; directory: string }>(
      `/api/tasks/${id}/open-folder`,
      { method: "POST" },
    ),
  listHistory: (url?: string) =>
    request<{ records: HistoryRecord[] }>(
      url ? `/api/history?url=${encodeURIComponent(url)}` : "/api/history",
    ),
  removeHistory: (id: string) =>
    request<{ ok: boolean }>(`/api/history/${id}`, { method: "DELETE" }),
  openHistoryFolder: (id: string) =>
    request<{ ok: boolean; directory: string }>(
      `/api/history/${id}/open-folder`,
      { method: "POST" },
    ),
  fileUrl: (id: string, filename?: string) =>
    withFilename(`/api/tasks/${id}/file`, filename),
  partialUrl: (id: string, filename?: string) =>
    withFilename(`/api/tasks/${id}/partial`, filename),
  subtitleModels: () =>
    request<SubtitleModelsResponse>("/api/subtitles/models"),
  createSubtitleJob: (payload: CreateSubtitleJobPayload) => {
    const form = new FormData()
    form.append("file", payload.file)
    form.append("model", payload.model)
    form.append("target_language", payload.target_language)
    form.append("bilingual", payload.bilingual ? "true" : "false")
    return request<SubtitleJobSnapshot>("/api/subtitles/jobs", {
      method: "POST",
      body: form,
    })
  },
  getSubtitleJob: (id: string) =>
    request<SubtitleJobSnapshot>(`/api/subtitles/jobs/${id}`),
  cancelSubtitleJob: (id: string) =>
    request<{ ok: boolean }>(`/api/subtitles/jobs/${id}`, { method: "DELETE" }),
  removeSubtitleJob: (id: string) =>
    request<{ ok: boolean }>(`/api/subtitles/jobs/${id}?purge=true`, {
      method: "DELETE",
    }),
  subtitleFileUrl: (id: string) => `/api/subtitles/jobs/${id}/file`,
}

function withFilename(path: string, filename?: string): string {
  const name = filename?.trim()
  return name ? `${path}?filename=${encodeURIComponent(name)}` : path
}

export function formatBytes(bytes?: number | null): string {
  if (bytes == null || bytes <= 0) return "未知大小"
  const units = ["B", "KB", "MB", "GB", "TB"]
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const rounded = value >= 100 || index === 0 ? Math.round(value) : value.toFixed(1)
  return `${rounded} ${units[index]}`
}

export function formatDuration(seconds?: number | null): string {
  if (seconds == null) return ""
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`
}

export function formatSpeed(bytesPerSecond?: number | null): string {
  if (!bytesPerSecond) return ""
  return `${formatBytes(bytesPerSecond)}/s`
}

export function formatEta(seconds?: number | null): string {
  if (seconds == null) return ""
  if (seconds < 60) return `${Math.round(seconds)}s`
  const minutes = Math.floor(seconds / 60)
  const secs = Math.round(seconds % 60)
  if (minutes < 60) return `${minutes}m ${secs}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}
