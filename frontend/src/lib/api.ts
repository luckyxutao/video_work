import type {
  Bookmark,
  BookmarkCategory,
  BookmarkListResponse,
  FetchTitleResponse,
  Health,
  HistoryRecord,
  ImportBookmarksResult,
  PasteCommitResponse,
  PastePreviewResponse,
  SearchTerm,
  SearchTermListResponse,
  SearchTermStats,
  SubtitleJobSnapshot,
  TaskSnapshot,
  Todo,
  TodoListResponse,
  UseTermResponse,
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

export interface BookmarkPayload {
  url: string
  title: string
  notes: string
  category_id: number | null
  pinned: boolean
  icon_url: string | null
}

export class ApiError extends Error {
  status: number
  detail: unknown

  constructor(message: string, status: number, detail: unknown) {
    super(message)
    this.name = "ApiError"
    this.status = status
    this.detail = detail
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init)
  if (!response.ok) {
    let message = `请求失败（${response.status}）`
    let detail: unknown = null
    try {
      const data = (await response.json()) as { detail?: unknown }
      detail = data.detail ?? null
      if (typeof data.detail === "string") {
        message = data.detail
      } else if (
        data.detail &&
        typeof data.detail === "object" &&
        typeof (data.detail as { message?: unknown }).message === "string"
      ) {
        message = (data.detail as { message: string }).message
      }
    } catch {
      // Non-JSON error body, keep the default message.
    }
    throw new ApiError(message, response.status, detail)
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
  listBookmarks: () => request<BookmarkListResponse>("/api/bookmarks"),
  createBookmark: (payload: BookmarkPayload) =>
    request<Bookmark>("/api/bookmarks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  updateBookmark: (id: string, payload: BookmarkPayload) =>
    request<Bookmark>(`/api/bookmarks/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  deleteBookmark: (id: string) =>
    request<{ ok: boolean }>(`/api/bookmarks/${id}`, { method: "DELETE" }),
  fetchBookmarkTitle: (url: string) =>
    request<FetchTitleResponse>("/api/bookmarks/fetch-title", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    }),
  uploadBookmarkPreview: (id: string, file: Blob) => {
    const form = new FormData()
    form.append("file", file, file instanceof File ? file.name : "preview.png")
    return request<Bookmark>(`/api/bookmarks/${id}/preview`, {
      method: "PUT",
      body: form,
    })
  },
  deleteBookmarkPreview: (id: string) =>
    request<Bookmark>(`/api/bookmarks/${id}/preview`, { method: "DELETE" }),
  exportBookmarksUrl: () => "/api/bookmarks/export",
  importBookmarks: (data: unknown, mode: "merge" | "replace") =>
    request<ImportBookmarksResult>("/api/bookmarks/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode, data }),
    }),
  createBookmarkCategory: (name: string) =>
    request<BookmarkCategory>("/api/bookmarks/categories", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  renameBookmarkCategory: (id: number, name: string) =>
    request<BookmarkCategory>(`/api/bookmarks/categories/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  deleteBookmarkCategory: (id: number) =>
    request<{ ok: boolean }>(`/api/bookmarks/categories/${id}`, {
      method: "DELETE",
    }),
  listSearchTerms: (includeArchived = false) =>
    request<SearchTermListResponse>(
      includeArchived
        ? "/api/search-terms?include_archived=true"
        : "/api/search-terms",
    ),
  createSearchTerm: (payload: { term: string; note?: string }) =>
    request<SearchTerm>("/api/search-terms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  updateSearchTerm: (
    id: string,
    payload: { term?: string; note?: string },
  ) =>
    request<SearchTerm>(`/api/search-terms/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  archiveSearchTerm: (id: string) =>
    request<{ ok: boolean }>(`/api/search-terms/${id}`, { method: "DELETE" }),
  deleteSearchTerm: (id: string) =>
    request<{ ok: boolean }>(`/api/search-terms/${id}?purge=true`, {
      method: "DELETE",
    }),
  restoreSearchTerm: (id: string) =>
    request<SearchTerm>(`/api/search-terms/${id}/restore`, {
      method: "POST",
    }),
  useSearchTerm: (id: string) =>
    request<UseTermResponse>(`/api/search-terms/${id}/use`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ delta: 1 }),
    }),
  previewSearchTermsPaste: (payload: {
    text: string
    split_mode: "line" | "line+delims"
  }) =>
    request<PastePreviewResponse>("/api/search-terms/paste/preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  commitSearchTermsPaste: (payload: {
    text: string
    split_mode: "line" | "line+delims"
    batch_note?: string
    selected?: string[]
  }) =>
    request<PasteCommitResponse>("/api/search-terms/paste", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  getSearchTermStats: (days: number) =>
    request<SearchTermStats>(`/api/search-terms/stats?days=${days}`),
  resetSearchTermUsage: () =>
    request<{
      ok: boolean
      usage_rows: number
      total_count: number
      reset_terms: number
    }>("/api/search-terms/usage/clear", { method: "POST" }),
  exportSearchTermsUrl: () => "/api/search-terms/export",
  getSearchTermsBackupStatus: () =>
    request<{
      last_backup_at: number | null
      interval_days: number
      due: boolean
    }>("/api/search-terms/export/status"),
  listTodos: () => request<TodoListResponse>("/api/search-terms/todos"),
  createTodo: (payload: {
    title: string
    note?: string
    due_date?: string | null
  }) =>
    request<Todo>("/api/search-terms/todos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  updateTodo: (
    id: string,
    payload: {
      title?: string
      note?: string
      due_date?: string | null
      done?: boolean
    },
  ) =>
    request<Todo>(`/api/search-terms/todos/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  deleteTodo: (id: string) =>
    request<{ ok: boolean }>(`/api/search-terms/todos/${id}`, {
      method: "DELETE",
    }),
  clearCompletedTodos: () =>
    request<{ ok: boolean; deleted: number }>(
      "/api/search-terms/todos/clear-completed",
      { method: "POST" },
    ),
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
