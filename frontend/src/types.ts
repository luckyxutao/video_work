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
