export interface VideoFormat {
  format_id: string
  ext: string | null
  resolution: string | null
  height: number | null
  fps: number | null
  vcodec: string | null
  acodec: string | null
  filesize: number | null
  tbr: number | null
  note: string | null
  has_video: boolean
  has_audio: boolean
}

export interface VideoInfo {
  id: string
  title: string
  thumbnail: string | null
  duration: number | null
  uploader: string | null
  webpage_url: string
  is_live: boolean
  formats: VideoFormat[]
}

export type TaskStatus =
  | "queued"
  | "downloading"
  | "processing"
  | "finished"
  | "error"
  | "cancelled"

export interface TaskSnapshot {
  id: string
  url: string
  title: string | null
  output_name: string | null
  download_dir: string | null
  format_label: string | null
  audio_only: boolean
  status: TaskStatus
  percent: number
  speed: number | null
  eta: number | null
  downloaded_bytes: number
  total_bytes: number | null
  filename: string | null
  save_dir: string
  has_file: boolean
  has_partial: boolean
  partial_bytes: number
  start_time: number | null
  end_time: number | null
  error: string | null
  created_at: number
  logs: string[]
}

export interface HistoryRecord {
  id: string
  task_id: string | null
  url: string
  title: string | null
  format_label: string | null
  filename: string
  filepath: string
  save_dir: string
  size: number | null
  finished_at: number
  file_exists: boolean
}

export interface Health {
  ok: boolean
  yt_dlp: string
  ffmpeg: boolean
  ffmpeg_path: string | null
  download_dir: string
  max_concurrency: number
  python: string
}

export type SubtitleJobStatus =
  | "queued"
  | "translating"
  | "finished"
  | "error"
  | "cancelled"

export interface SubtitleJobSnapshot {
  id: string
  filename: string
  status: SubtitleJobStatus
  model: string
  target_language: string
  bilingual: boolean
  total: number
  translated: number
  percent: number
  error: string | null
  warning: string | null
  result_filename: string | null
  created_at: number
  finished_at: number | null
}

export interface BookmarkCategory {
  id: number
  name: string
  sort_order: number
}

export interface Bookmark {
  id: string
  url: string
  title: string
  notes: string
  category_id: number | null
  category_name: string | null
  pinned: boolean
  icon_url: string | null
  has_preview: boolean
  preview_url: string | null
  created_at: number
  updated_at: number
}

export interface BookmarkListResponse {
  categories: BookmarkCategory[]
  bookmarks: Bookmark[]
}

export interface FetchTitleResponse {
  title: string
  icon_url: string | null
}

export interface ImportBookmarksResult {
  added: number
  skipped: number
  categories_created: number
}

export type TermSourceKind = "manual" | "paste" | "analysis"

export interface TermSourceItem {
  kind: TermSourceKind
  created_at: number
  batch_id: string | null
  batch_label: string
  detail: Record<string, unknown>
}

export interface TermAnalysisMetrics {
  batch_id: string | null
  batch_label: string
  count: number | null
  doc_freq: number | null
  coverage: number | null
  heat: number | null
  generated_at: string | null
}

export interface SearchTerm {
  id: string
  term: string
  norm_term: string
  note: string
  sources: TermSourceKind[]
  source_items: TermSourceItem[]
  use_count: number
  last_used_at: number | null
  created_at: number
  updated_at: number
  archived_at: number | null
  analysis: TermAnalysisMetrics | null
}

export interface SearchTermSummary {
  total: number
  by_source: Record<TermSourceKind, number>
  multi_source: number
}

export interface SearchTermListResponse {
  terms: SearchTerm[]
  summary: SearchTermSummary
}

export type PasteItemStatus =
  | "new"
  | "existing"
  | "duplicate"
  | "archived"
  | "invalid"

export interface PastePreviewItem {
  line_no: number
  term: string
  norm_term: string
  status: PasteItemStatus
  existing_id: string | null
  reason: string | null
}

export interface PastePreviewSummary {
  lines: number
  valid: number
  new: number
  existing: number
  duplicate: number
  archived: number
  invalid: number
}

export interface PastePreviewResponse {
  items: PastePreviewItem[]
  summary: PastePreviewSummary
}

export interface PasteCommitResponse {
  batch_id: string
  created: number
  skipped: number
}

export interface SearchTermDayEntry {
  id: string
  term: string
  count: number
  sources: TermSourceKind[]
}

export interface SearchTermDaily {
  date: string
  count: number
  terms: SearchTermDayEntry[]
}

export interface SearchTermRankItem {
  id: string
  term: string
  sources: TermSourceKind[]
  use_count: number
  last_used_at: number | null
  analysis: TermAnalysisMetrics | null
}

export interface SearchTermStatsSummary extends SearchTermSummary {
  today_total: number
  last7_total: number
  range_total: number
  active_days: number
  longest_streak: number
  top_term: { id: string; term: string; use_count: number } | null
}

export interface SearchTermStats {
  range: { from: string; to: string; days: number }
  summary: SearchTermStatsSummary
  daily: SearchTermDaily[]
  ranking: SearchTermRankItem[]
}

export interface UseTermResponse {
  date: string
  today_count: number
  term: SearchTerm
}

export interface Todo {
  id: string
  title: string
  note: string
  due_date: string | null
  done: boolean
  created_at: number
  updated_at: number
  completed_at: number | null
}

export interface TodoSummary {
  total: number
  active: number
  done: number
}

export interface TodoListResponse {
  todos: Todo[]
  summary: TodoSummary
}
