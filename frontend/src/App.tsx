import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react"
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileDown,
  Film,
  FolderOpen,
  Globe,
  History,
  Languages,
  Link2,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Terminal,
  Trash2,
} from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { SearchTermsPage } from "@/components/search-terms"
import { SubtitleTranslatorPage } from "@/components/subtitle-translator"
import { UrlManagerPage } from "@/components/url-manager"
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import { Switch } from "@/components/ui/switch"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  api,
  formatBytes,
  formatDuration,
  formatEta,
  formatSpeed,
  type CreateTaskPayload,
} from "@/lib/api"
import { playFinishedBeep, primeSound } from "@/lib/sound"
import { cn } from "@/lib/utils"
import type {
  Health,
  HistoryRecord,
  TaskSnapshot,
  TaskStatus,
  VideoFormat,
  VideoInfo,
} from "@/types"

const TERMINAL_STATUSES: TaskStatus[] = ["finished", "error", "cancelled"]

const STATUS_META: Record<
  TaskStatus,
  { label: string; variant: "default" | "secondary" | "destructive" | "outline" }
> = {
  queued: { label: "排队中", variant: "outline" },
  downloading: { label: "下载中", variant: "secondary" },
  processing: { label: "处理中", variant: "secondary" },
  finished: { label: "已完成", variant: "default" },
  error: { label: "失败", variant: "destructive" },
  cancelled: { label: "已暂停", variant: "outline" },
}

const QUALITY_LABELS: Record<string, string> = {
  "2160p": "4K · 2160p",
  "1440p": "2K · 1440p",
  "1080p": "1080p",
  "720p": "720p",
  "480p": "480p",
  "360p": "360p",
}

function defaultSelection(info: VideoInfo, ffmpeg: boolean): string {
  const videoFormats = info.formats.filter((format) => format.has_video)
  if (videoFormats.length === 0) return "audio-mp3"
  if (ffmpeg) return "best"
  const sorted = [...videoFormats].sort(
    (a, b) => (b.height ?? 0) - (a.height ?? 0),
  )
  const muxed = sorted.find((format) => format.has_audio)
  return muxed?.format_id ?? "best"
}

function formatOptionLabel(format: VideoFormat): string {
  const parts = [format.resolution ?? "未知分辨率"]
  if (format.fps) parts.push(`${Math.round(format.fps)}fps`)
  if (format.ext) parts.push(format.ext)
  if (format.filesize) parts.push(formatBytes(format.filesize))
  parts.push(format.has_audio ? "含音轨" : "自动配最佳音轨")
  return parts.join(" · ")
}

function formatDescription(format: VideoFormat): string {
  const parts = [format.resolution ?? "视频"]
  if (format.fps) parts.push(`${Math.round(format.fps)}fps`)
  if (format.ext) parts.push(format.ext)
  if (!format.has_audio) parts.push("自动配最佳音轨")
  return parts.join(" · ")
}

function triggerDownload(url: string, filename: string): void {
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function logLineClass(line: string): string {
  if (line.includes(" ERROR ")) return "text-red-400"
  if (line.includes(" WARN ")) return "text-amber-300"
  if (line.includes("[debug]")) return "text-zinc-500"
  return "text-zinc-300"
}

export default function App() {
  const [page, setPage] = useState<"download" | "subtitle" | "links" | "terms">(
    "terms",
  )
  const [health, setHealth] = useState<Health | null>(null)
  const [url, setUrl] = useState(() => {
    try {
      return localStorage.getItem("video-work:last-url") ?? ""
    } catch {
      return ""
    }
  })
  const [parsing, setParsing] = useState(false)
  const [info, setInfo] = useState<VideoInfo | null>(null)
  const [selection, setSelection] = useState("best")
  const [creating, setCreating] = useState(false)
  const [nameDialogOpen, setNameDialogOpen] = useState(false)
  const [downloadName, setDownloadName] = useState("")
  const [downloadDir, setDownloadDir] = useState(() => {
    try {
      return localStorage.getItem("video-work:download-dir") ?? ""
    } catch {
      return ""
    }
  })
  const [rangeStart, setRangeStart] = useState("")
  const [rangeEnd, setRangeEnd] = useState("")
  const [tasks, setTasks] = useState<TaskSnapshot[]>([])
  const [history, setHistory] = useState<HistoryRecord[]>([])
  const [showHistory, setShowHistory] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [cookiesBrowser, setCookiesBrowser] = useState("none")
  const [referer, setReferer] = useState("")
  const [userAgent, setUserAgent] = useState("")
  const [proxy, setProxy] = useState(() => {
    try {
      return localStorage.getItem("video-work:proxy") ?? ""
    } catch {
      return ""
    }
  })
  const [directConnection, setDirectConnection] = useState(() => {
    try {
      return localStorage.getItem("video-work:direct") !== "0"
    } catch {
      return true
    }
  })
  const [hlsDownloader, setHlsDownloader] = useState("auto")
  const [concurrentFragments, setConcurrentFragments] = useState("8")
  const [saveDialog, setSaveDialog] = useState<{
    id: string
    kind: "file" | "partial"
    defaultName: string
  } | null>(null)
  const streams = useRef<Map<string, EventSource>>(new Map())

  const openSaveDialog = useCallback(
    (task: TaskSnapshot, kind: "file" | "partial") => {
      setSaveDialog({
        id: task.id,
        kind,
        defaultName:
          kind === "file"
            ? (task.filename ?? task.output_name ?? "video")
            : `${task.filename ?? task.title ?? task.output_name ?? "video"} (部分)`,
      })
    },
    [],
  )

  function handleSaveFile(filename: string) {
    if (!saveDialog) return
    const url =
      saveDialog.kind === "file"
        ? api.fileUrl(saveDialog.id, filename)
        : api.partialUrl(saveDialog.id, filename)
    triggerDownload(url, filename)
    setSaveDialog(null)
  }

  const refreshHistory = useCallback(async () => {
    try {
      const data = await api.listHistory()
      setHistory(data.records)
    } catch {
      // Backend not up yet; the history panel stays empty.
    }
  }, [])

  const watchTask = useCallback((id: string) => {
    if (streams.current.has(id)) return
    const source = new EventSource(`/api/tasks/${id}/events`)
    streams.current.set(id, source)

    source.onmessage = (event) => {
      const snapshot = JSON.parse(event.data) as TaskSnapshot
      setTasks((prev) => {
        const exists = prev.some((task) => task.id === snapshot.id)
        return exists
          ? prev.map((task) => (task.id === snapshot.id ? snapshot : task))
          : [snapshot, ...prev]
      })

      if (TERMINAL_STATUSES.includes(snapshot.status)) {
        source.close()
        streams.current.delete(id)
        if (snapshot.status === "finished") {
          playFinishedBeep()
          void refreshHistory()
        } else if (snapshot.status === "error") {
          toast.error("下载失败", { description: snapshot.error ?? undefined })
        }
      }
    }

    source.onerror = () => {
      source.close()
      streams.current.delete(id)
    }
  }, [refreshHistory])

  useEffect(() => {
    void refreshHistory()
  }, [refreshHistory])

  const refreshTasks = useCallback(async () => {
    try {
      const list = await api.listTasks()
      setTasks(list)
      list
        .filter((task) => !TERMINAL_STATUSES.includes(task.status))
        .forEach((task) => watchTask(task.id))
    } catch {
      // Backend not up yet; the health request already surfaces the error.
    }
  }, [watchTask])

  useEffect(() => {
    try {
      localStorage.setItem("video-work:last-url", url)
    } catch {
      // Ignore storage failures (private mode etc.)
    }
  }, [url])

  useEffect(() => {
    try {
      localStorage.setItem("video-work:proxy", proxy)
    } catch {
      // Ignore storage failures (private mode etc.)
    }
  }, [proxy])

  useEffect(() => {
    try {
      localStorage.setItem("video-work:direct", directConnection ? "1" : "0")
    } catch {
      // Ignore storage failures (private mode etc.)
    }
  }, [directConnection])

  useEffect(() => {
    try {
      localStorage.setItem("video-work:download-dir", downloadDir)
    } catch {
      // Ignore storage failures (private mode etc.)
    }
  }, [downloadDir])

  useEffect(() => {
    api
      .health()
      .then(setHealth)
      .catch(() =>
        toast.error("无法连接后端", {
          description: "请确认 uvicorn 已在 8000 端口启动",
        }),
      )
    void refreshTasks()

    const activeStreams = streams.current
    return () => {
      activeStreams.forEach((source) => source.close())
      activeStreams.clear()
    }
  }, [refreshTasks])

  const videoFormats = useMemo(() => {
    if (!info) return []
    const seen = new Set<string>()
    return info.formats.filter((format) => {
      if (!format.has_video) return false
      if (seen.has(format.format_id)) return false
      seen.add(format.format_id)
      return true
    })
  }, [info])

  const selectedFormat = useMemo(
    () => info?.formats.find((format) => format.format_id === selection) ?? null,
    [info, selection],
  )
  const autoAudio = Boolean(
    selectedFormat?.has_video && !selectedFormat.has_audio,
  )
  const formatHint =
    selection === "best"
      ? "自动选择最佳视频流和最佳音轨，需要时用 ffmpeg 合并。"
      : QUALITY_LABELS[selection]
        ? "在该画质内自动选择最佳视频流和最佳音轨。"
        : autoAudio
          ? "该格式没有音轨，下载时会自动合并最佳音轨。"
          : null

  function requestOptions() {
    return {
      cookies_from_browser:
        cookiesBrowser === "none" ? undefined : cookiesBrowser,
      referer: referer.trim() || undefined,
      user_agent: userAgent.trim() || undefined,
      proxy: directConnection ? undefined : proxy.trim() || undefined,
      direct_connection: directConnection,
    }
  }

  async function handleParse(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const target = url.trim()
    if (!target) return

    setParsing(true)
    setInfo(null)
    try {
      const data = await api.parse(target, requestOptions())
      setInfo(data)
      setSelection(defaultSelection(data, health?.ffmpeg ?? false))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "解析失败")
    } finally {
      setParsing(false)
    }
  }

  async function handleDownload() {
    if (!info) return
    primeSound()
    setCreating(true)
    try {
      let previous: HistoryRecord[] = []
      try {
        previous = (await api.listHistory(info.webpage_url)).records
      } catch {
        // A failed history lookup should not block a download.
      }
      if (previous.length > 0) {
        const record = previous[0]
        const when = new Date(record.finished_at * 1000).toLocaleString()
        const fileState = record.file_exists ? "文件仍在" : "文件已删除"
        const proceed = window.confirm(
          `该视频已于 ${when} 下载过（${record.format_label ?? "未知格式"}，${fileState}）。\n仍要重新下载吗？`,
        )
        if (!proceed) return
      }

      const common: CreateTaskPayload = {
        url: info.webpage_url,
        title: info.title,
        output_name: downloadName.trim() || undefined,
        download_dir: downloadDir.trim() || undefined,
        ...requestOptions(),
        concurrent_fragments: Number(concurrentFragments) || undefined,
        hls_downloader: hlsDownloader,
        start_time: rangeStart.trim() || undefined,
        end_time: rangeEnd.trim() || undefined,
      }
      let payload: CreateTaskPayload

      if (selection === "audio-mp3" || selection === "audio-m4a") {
        const codec = selection === "audio-m4a" ? "m4a" : "mp3"
        payload = {
          ...common,
          audio_only: true,
          audio_format: codec,
          format_label: codec === "m4a" ? "仅音频 · M4A" : "仅音频 · MP3",
        }
      } else if (QUALITY_LABELS[selection]) {
        payload = {
          ...common,
          quality: selection,
          format_label: QUALITY_LABELS[selection],
        }
      } else if (selection === "best") {
        payload = { ...common, format_label: "自动最佳" }
      } else {
        const format = info.formats.find((item) => item.format_id === selection)
        if (!format) {
          toast.error("所选格式无效，请重新解析")
          return
        }
        payload = {
          ...common,
          format_id: format.format_id,
          format_label: formatDescription(format),
          format_has_audio: format.has_audio,
        }
      }

      const task = await api.createTask(payload)
      setTasks((prev) => [task, ...prev])
      watchTask(task.id)
      setNameDialogOpen(false)
      toast.success("已加入下载队列")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "创建任务失败")
    } finally {
      setCreating(false)
    }
  }

  async function handleCancel(id: string) {
    try {
      await api.cancelTask(id)
      toast.info("已暂停，重新添加同一链接可续传")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "暂停失败")
    }
  }

  async function handleRemove(id: string) {
    try {
      await api.removeTask(id)
      setTasks((prev) => prev.filter((task) => task.id !== id))
      toast.success("任务已删除")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败")
    }
  }

  async function handleOpenFolder(id: string) {
    try {
      await api.openTaskFolder(id)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开下载目录")
    }
  }

  async function handleRetry(id: string) {
    primeSound()
    try {
      const task = await api.retryTask(id)
      setTasks((prev) => [task, ...prev])
      watchTask(task.id)
      toast.success("已开始续传")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "续传失败")
    }
  }

  async function handleRemoveHistory(record: HistoryRecord) {
    if (!window.confirm("删除这条下载记录？已下载的文件不会被删除。")) return
    try {
      await api.removeHistory(record.id)
      setHistory((prev) => prev.filter((item) => item.id !== record.id))
      toast.success("已删除下载记录")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除记录失败")
    }
  }

  async function handleOpenHistoryFolder(record: HistoryRecord) {
    try {
      await api.openHistoryFolder(record.id)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开下载目录")
    }
  }

  return (
    <div className="min-h-screen bg-muted/30">
      <header className="border-b bg-background">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-4">
          <div className="flex items-center gap-3">
            <div className="flex size-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <Film className="size-5" />
            </div>
            <div>
              <h1 className="text-base font-semibold leading-tight">Video Work</h1>
              <p className="text-xs text-muted-foreground">基于 yt-dlp 的视频下载</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="font-mono text-xs">
              yt-dlp {health?.yt_dlp ?? "…"}
            </Badge>
            {health && (
              <Badge
                variant={health.ffmpeg ? "secondary" : "destructive"}
                className="text-xs"
              >
                {health.ffmpeg ? "ffmpeg 就绪" : "未检测到 ffmpeg"}
              </Badge>
            )}
          </div>
        </div>
        <div className="mx-auto max-w-5xl px-4">
          <nav className="flex gap-1">
            <button
              type="button"
              onClick={() => setPage("terms")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                page === "terms"
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Search className="size-4" />
              搜索词管理
            </button>
            <button
              type="button"
              onClick={() => setPage("links")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                page === "links"
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Globe className="size-4" />
              网址管理
            </button>
            <button
              type="button"
              onClick={() => setPage("download")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                page === "download"
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Download className="size-4" />
              视频下载
            </button>
            <button
              type="button"
              onClick={() => setPage("subtitle")}
              className={cn(
                "flex items-center gap-1.5 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors",
                page === "subtitle"
                  ? "border-primary text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
            >
              <Languages className="size-4" />
              字幕翻译
            </button>
          </nav>
        </div>
      </header>

      <main
        className={cn(
          "mx-auto max-w-5xl space-y-6 px-4 py-6",
          page !== "download" && "hidden",
        )}
      >
        {health && !health.ffmpeg && (
          <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <p>
              未检测到 ffmpeg：高清视频的音视频合并和 MP3 转换会失败。安装后重启后端即可，
              例如{" "}
              <code className="rounded bg-amber-100 px-1 font-mono text-xs">
                winget install ffmpeg
              </code>
              。
            </p>
          </div>
        )}

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Link2 className="size-4" />
              解析链接
            </CardTitle>
            <CardDescription>
              支持 YouTube、Bilibili 等 yt-dlp 支持的站点
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <form onSubmit={handleParse} className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                onFocus={(event) => event.currentTarget.select()}
                placeholder="粘贴新链接，添加下载任务…"
                className="sm:flex-1"
              />
              <Button type="submit" disabled={parsing || !url.trim()}>
                {parsing && <Loader2 className="size-4 animate-spin" />}
                解析
              </Button>
            </form>

            <div className="space-y-1">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  <FolderOpen className="size-3.5" />
                  下载目录（全局）
                </span>
                <Input
                  value={downloadDir}
                  onChange={(event) => setDownloadDir(event.target.value)}
                  onFocus={(event) => event.currentTarget.select()}
                  placeholder={
                    health?.download_dir
                      ? `默认：${health.download_dir}`
                      : "留空使用后端默认目录"
                  }
                  className="h-8 sm:flex-1"
                  spellCheck={false}
                />
              </div>
              <p className="text-xs text-muted-foreground">
                所有新任务都下载到这里（自动创建）；留空使用后端默认目录，
                已添加的任务不受影响。
              </p>
            </div>

            <div className="rounded-md border">
              <button
                type="button"
                onClick={() => setShowAdvanced((value) => !value)}
                className="flex w-full items-center justify-between px-3 py-2 text-xs text-muted-foreground"
              >
                <span>高级选项：Cookie / 请求头</span>
                {showAdvanced ? (
                  <ChevronUp className="size-3.5" />
                ) : (
                  <ChevronDown className="size-3.5" />
                )}
              </button>
              {showAdvanced && (
                <div className="grid gap-3 border-t p-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">浏览器 Cookie</p>
                    <Select
                      value={cookiesBrowser}
                      onValueChange={setCookiesBrowser}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">不使用</SelectItem>
                        <SelectItem value="chrome">Chrome</SelectItem>
                        <SelectItem value="edge">Edge</SelectItem>
                        <SelectItem value="firefox">Firefox</SelectItem>
                        <SelectItem value="brave">Brave</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">HLS 下载器</p>
                    <Select
                      value={hlsDownloader}
                      onValueChange={setHlsDownloader}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">自动（默认）</SelectItem>
                        <SelectItem value="native">
                          原生 · 多分片并发（推荐）
                        </SelectItem>
                        <SelectItem value="ffmpeg">
                          ffmpeg · 兼容性好但慢
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">并发分片数</p>
                    <Select
                      value={concurrentFragments}
                      onValueChange={setConcurrentFragments}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="1">1（顺序）</SelectItem>
                        <SelectItem value="2">2</SelectItem>
                        <SelectItem value="4">4</SelectItem>
                        <SelectItem value="8">8（推荐）</SelectItem>
                        <SelectItem value="16">16</SelectItem>
                        <SelectItem value="24">24</SelectItem>
                        <SelectItem value="32">32</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">
                      Referer（可选）
                    </p>
                    <Input
                      value={referer}
                      onChange={(event) => setReferer(event.target.value)}
                      placeholder="https://..."
                    />
                  </div>
                  <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 sm:col-span-2">
                    <div className="space-y-0.5">
                      <p className="text-xs font-medium">直连（不走代理）</p>
                      <p className="text-xs text-muted-foreground">
                        开启后忽略代理地址、系统代理和 HTTP(S)_PROXY 环境变量；
                        关闭后使用下方代理地址，未填写则跟随系统代理。
                      </p>
                    </div>
                    <Switch
                      checked={directConnection}
                      onCheckedChange={setDirectConnection}
                      aria-label="直连（不走代理）"
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <p className="text-xs text-muted-foreground">
                      代理地址（可选，HTTP / SOCKS5）
                    </p>
                    <Input
                      value={proxy}
                      onChange={(event) => setProxy(event.target.value)}
                      placeholder={
                        directConnection
                          ? "已开启直连，代理地址不生效"
                          : "http://127.0.0.1:7890"
                      }
                      disabled={directConnection}
                    />
                  </div>
                  <div className="space-y-1 sm:col-span-2">
                    <p className="text-xs text-muted-foreground">
                      User-Agent（可选）
                    </p>
                    <Input
                      value={userAgent}
                      onChange={(event) => setUserAgent(event.target.value)}
                      placeholder="Mozilla/5.0 ..."
                    />
                  </div>
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    并发分片只对 HLS/m3u8 的原生下载器生效；如果原生下载失败，
                    把 HLS 下载器切到 ffmpeg。ffmpeg 不支持 SOCKS 代理，SOCKS
                    请配合原生 HLS 使用。Cookie 只在本机读取并交给 yt-dlp，
                    不会上传。
                  </p>
                </div>
              )}
            </div>

            {info && (
              <div className="space-y-4 rounded-lg border p-3">
                <div className="flex flex-col gap-3 sm:flex-row">
                  {info.thumbnail ? (
                    <img
                      src={info.thumbnail}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="aspect-video w-full rounded-md object-cover sm:w-40"
                    />
                  ) : (
                    <div className="flex aspect-video w-full items-center justify-center rounded-md bg-muted sm:w-40">
                      <Film className="size-8 text-muted-foreground" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="line-clamp-2 font-medium">{info.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {[info.uploader, formatDuration(info.duration)]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {info.is_live && <Badge variant="destructive">直播流</Badge>}
                    <a
                      href={info.webpage_url}
                      target="_blank"
                      rel="noreferrer"
                      className="block truncate text-xs text-muted-foreground underline-offset-2 hover:underline"
                    >
                      {info.webpage_url}
                    </a>
                  </div>
                </div>

                <div className="flex flex-col gap-2 sm:flex-row">
                  <Select value={selection} onValueChange={setSelection}>
                    <SelectTrigger className="w-full sm:flex-1">
                      <SelectValue placeholder="选择格式" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="best">
                        自动最佳（最佳视频 + 最佳音频）
                      </SelectItem>
                      <SelectGroup>
                        <SelectLabel>画质预设</SelectLabel>
                        {Object.entries(QUALITY_LABELS).map(([value, label]) => (
                          <SelectItem key={value} value={value}>
                            {label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                      <SelectGroup>
                        <SelectLabel>仅音频</SelectLabel>
                        <SelectItem value="audio-mp3">MP3 · 192kbps</SelectItem>
                        <SelectItem value="audio-m4a">M4A · 最佳质量</SelectItem>
                      </SelectGroup>
                      {videoFormats.length > 0 && (
                        <SelectGroup>
                          <SelectLabel>手动选择视频格式</SelectLabel>
                          {videoFormats.map((format) => (
                            <SelectItem
                              key={format.format_id}
                              value={format.format_id}
                            >
                              {formatOptionLabel(format)}
                            </SelectItem>
                          ))}
                        </SelectGroup>
                      )}
                    </SelectContent>
                  </Select>
                  <Button
                    onClick={() => {
                      if (!info) return
                      setDownloadName(info.title)
                      setNameDialogOpen(true)
                    }}
                    disabled={creating}
                  >
                    <Download className="size-4" />
                    开始下载
                  </Button>
                </div>

                {formatHint && (
                  <p className="text-xs text-muted-foreground">{formatHint}</p>
                )}

                <div className="space-y-1">
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <span className="shrink-0 text-xs text-muted-foreground">
                      只下载片段（可选）
                    </span>
                    <Input
                      value={rangeStart}
                      onChange={(event) => setRangeStart(event.target.value)}
                      placeholder="开始 00:10:00"
                      className="h-8 sm:flex-1"
                    />
                    <span className="text-xs text-muted-foreground">至</span>
                    <Input
                      value={rangeEnd}
                      onChange={(event) => setRangeEnd(event.target.value)}
                      placeholder="结束 00:20:00"
                      className="h-8 sm:flex-1"
                    />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    留空表示下载完整视频。格式 HH:MM:SS 或 MM:SS；片段下载使用
                    ffmpeg，只下载指定时间段，不支持续传。
                  </p>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">下载任务</h2>
            <Button variant="ghost" size="sm" onClick={() => void refreshTasks()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
          </div>

          {tasks.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed py-12 text-center text-sm text-muted-foreground">
              <Film className="size-6" />
              还没有下载任务
            </div>
          ) : (
            <div className="space-y-3">
              {tasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  onCancel={handleCancel}
                  onRemove={handleRemove}
                  onRetry={handleRetry}
                  onSave={openSaveDialog}
                  onOpenFolder={handleOpenFolder}
                />
              ))}
            </div>
          )}
        </section>

        <section className="space-y-3">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowHistory((value) => !value)}
              className="flex items-center gap-2 text-sm font-semibold"
            >
              <History className="size-4" />
              下载记录
              <span className="text-xs font-normal text-muted-foreground">
                {history.length > 0 ? `${history.length} 条` : "暂无"}
              </span>
              {showHistory ? (
                <ChevronUp className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronDown className="size-3.5 text-muted-foreground" />
              )}
            </button>
            <Button variant="ghost" size="sm" onClick={() => void refreshHistory()}>
              <RefreshCw className="size-3.5" />
              刷新
            </Button>
          </div>

          {showHistory &&
            (history.length === 0 ? (
              <div className="rounded-lg border border-dashed py-8 text-center text-sm text-muted-foreground">
                还没有下载记录；下载完成后会自动记录，删除文件后记录仍会保留。
              </div>
            ) : (
              <div className="space-y-2">
                {history.map((record) => (
                  <HistoryRow
                    key={record.id}
                    record={record}
                    onOpenFolder={handleOpenHistoryFolder}
                    onRemove={handleRemoveHistory}
                  />
                ))}
              </div>
            ))}
        </section>
      </main>

      <main
        className={cn(
          "mx-auto max-w-5xl space-y-6 px-4 py-6",
          page !== "subtitle" && "hidden",
        )}
      >
        <SubtitleTranslatorPage />
      </main>

      <main
        className={cn(
          "mx-auto max-w-5xl space-y-6 px-4 py-6",
          page !== "links" && "hidden",
        )}
      >
        <UrlManagerPage active={page === "links"} />
      </main>

      <main
        className={cn(
          "mx-auto max-w-5xl space-y-6 px-4 py-6",
          page !== "terms" && "hidden",
        )}
      >
        <SearchTermsPage active={page === "terms"} />
      </main>

      <DownloadNameDialog
        open={nameDialogOpen}
        name={downloadName}
        creating={creating}
        onNameChange={setDownloadName}
        onOpenChange={setNameDialogOpen}
        onConfirm={() => void handleDownload()}
      />

      <SaveFileDialog
        open={saveDialog !== null}
        defaultName={saveDialog?.defaultName ?? ""}
        onOpenChange={(open) => {
          if (!open) setSaveDialog(null)
        }}
        onSave={handleSaveFile}
      />
    </div>
  )
}

function TaskCard({
  task,
  onCancel,
  onRemove,
  onRetry,
  onSave,
  onOpenFolder,
}: {
  task: TaskSnapshot
  onCancel: (id: string) => void
  onRemove: (id: string) => void
  onRetry: (id: string) => void
  onSave: (task: TaskSnapshot, kind: "file" | "partial") => void
  onOpenFolder: (id: string) => void
}) {
  const meta = STATUS_META[task.status]
  const active =
    task.status === "downloading" ||
    task.status === "processing" ||
    task.status === "queued"
  const canPlayPartial = task.has_partial && !active

  const [showLogs, setShowLogs] = useState(task.status === "error")
  const logsTouched = useRef(false)
  const logRef = useRef<HTMLDivElement>(null)
  const logs = task.logs ?? []
  const logCount = logs.length

  useEffect(() => {
    if (
      !logsTouched.current &&
      (task.status === "downloading" ||
        task.status === "processing" ||
        task.status === "error")
    ) {
      setShowLogs(true)
    }
  }, [task.status])

  useEffect(() => {
    if (showLogs && logRef.current) {
      logRef.current.scrollTop = logRef.current.scrollHeight
    }
  }, [logCount, showLogs])

  async function copyLogs() {
    try {
      await navigator.clipboard.writeText(logs.join("\n"))
      toast.success("日志已复制")
    } catch {
      toast.error("复制失败，请手动选择文本")
    }
  }

  async function copySaveDir() {
    const name = folderName(task.save_dir)
    try {
      await navigator.clipboard.writeText(name)
      toast.success("文件夹名已复制", { description: name })
    } catch {
      toast.error("复制失败，请手动选择文本")
    }
  }

  const rangeLabel =
    task.start_time != null || task.end_time != null
      ? `片段 ${formatDuration(task.start_time ?? 0)}–${
          task.end_time != null ? formatDuration(task.end_time) : "结尾"
        }`
      : null

  const progressParts = [
    task.total_bytes
      ? `${formatBytes(task.downloaded_bytes)} / ${formatBytes(task.total_bytes)}`
      : formatBytes(task.downloaded_bytes),
    formatSpeed(task.speed),
    task.eta != null ? `剩余 ${formatEta(task.eta)}` : "",
  ].filter(Boolean)

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">
              {task.title ?? task.url}
            </p>
            <p className="mt-0.5 truncate text-xs text-muted-foreground">
              {[
                task.filename ??
                  task.format_label ??
                  (task.audio_only ? "仅音频 · MP3" : "自动最佳格式"),
                rangeLabel,
              ]
                .filter(Boolean)
                .join(" · ")}
            </p>
            <a
              href={task.url}
              target="_blank"
              rel="noreferrer"
              title={task.url}
              className="mt-0.5 block truncate text-xs text-muted-foreground underline-offset-2 hover:underline"
            >
              {task.url}
            </a>
            <button
              type="button"
              onClick={() => void copySaveDir()}
              title={`点击复制文件夹名：${folderName(task.save_dir)}`}
              className="group mt-0.5 flex max-w-full items-center gap-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <FolderOpen className="size-3 shrink-0" />
              <span className="shrink-0">保存到</span>
              <span className="truncate">{task.save_dir}</span>
              <Copy className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100" />
            </button>
          </div>
          <Badge variant={meta.variant} className="shrink-0">
            {meta.label}
          </Badge>
        </div>

        {(task.status === "downloading" || task.status === "processing") && (
          <div className="space-y-1.5">
            <Progress value={task.percent} />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>{task.percent.toFixed(1)}%</span>
              <span>{progressParts.join(" · ")}</span>
            </div>
          </div>
        )}

        {task.status === "error" && task.error && (
          <p className="flex items-start gap-1.5 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span className="whitespace-pre-wrap break-all">{task.error}</span>
          </p>
        )}

        {canPlayPartial && (
          <p className="text-xs text-muted-foreground">
            已下载 {formatBytes(task.partial_bytes)}，可播放已下载部分，
            或重新添加同一链接续传。
          </p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground"
              onClick={() => onOpenFolder(task.id)}
            >
              <FolderOpen className="size-4" />
              打开目录
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="text-muted-foreground"
              onClick={() => {
                logsTouched.current = true
                setShowLogs((value) => !value)
              }}
            >
              <Terminal className="size-4" />
              日志{logCount > 0 ? ` (${logCount})` : ""}
              {showLogs ? (
                <ChevronUp className="size-3.5" />
              ) : (
                <ChevronDown className="size-3.5" />
              )}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {canPlayPartial && (
              <>
                <Button size="sm" asChild>
                  <a
                    href={`/api/tasks/${task.id}/preview.mp4`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <Play className="size-4" />
                    播放已下载部分
                  </a>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onSave(task, "partial")}
                >
                  <FileDown className="size-4" />
                  保存原始部分
                </Button>
              </>
            )}
            {task.status === "finished" && task.has_file && (
              <Button size="sm" onClick={() => onSave(task, "file")}>
                <Download className="size-4" />
                保存文件
              </Button>
            )}
            {!active && task.status !== "finished" && (
              <Button size="sm" onClick={() => onRetry(task.id)}>
                <RefreshCw className="size-4" />
                继续下载
              </Button>
            )}
            {active && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => onCancel(task.id)}
              >
                <Pause className="size-4" />
                暂停
              </Button>
            )}
            {!active && (
              <Button
                size="sm"
                variant="ghost"
                className="text-muted-foreground"
                onClick={() => {
                  if (
                    task.has_partial &&
                    !window.confirm(
                      "删除任务会同时清除未完成的文件，之后无法续传。确定删除？",
                    )
                  ) {
                    return
                  }
                  onRemove(task.id)
                }}
              >
                <Trash2 className="size-4" />
                删除
              </Button>
            )}
          </div>
        </div>

        {showLogs && (
          <div className="overflow-hidden rounded-md border border-zinc-800 bg-zinc-950">
            <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5">
              <span className="font-mono text-[11px] text-zinc-400">
                yt-dlp 过程日志
              </span>
              <button
                type="button"
                onClick={() => void copyLogs()}
                className="flex items-center gap-1 text-[11px] text-zinc-400 transition-colors hover:text-zinc-100"
              >
                <Copy className="size-3" />
                复制
              </button>
            </div>
            <div
              ref={logRef}
              className="max-h-56 overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed"
            >
              {logCount === 0 ? (
                <p className="text-zinc-500">等待日志…</p>
              ) : (
                logs.map((line, index) => (
                  <div
                    key={index}
                    className={cn(
                      "whitespace-pre-wrap break-all",
                      logLineClass(line),
                    )}
                  >
                    {line}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function DownloadNameDialog({
  open,
  name,
  creating,
  onNameChange,
  onOpenChange,
  onConfirm,
}: {
  open: boolean
  name: string
  creating: boolean
  onNameChange: (name: string) => void
  onOpenChange: (open: boolean) => void
  onConfirm: () => void
}) {
  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim() || creating) return
    onConfirm()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>开始下载</DialogTitle>
            <DialogDescription>
              输入文件夹名称，下载的文件会保存到该文件夹中。
            </DialogDescription>
          </DialogHeader>
          <Input
            value={name}
            onChange={(event) => onNameChange(event.target.value)}
            onFocus={(event) => event.currentTarget.select()}
            placeholder="文件夹名称"
            maxLength={180}
            autoFocus
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={creating}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" disabled={creating || !name.trim()}>
              {creating ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Download className="size-4" />
              )}
              确认下载
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function SaveFileDialog({
  open,
  defaultName,
  onOpenChange,
  onSave,
}: {
  open: boolean
  defaultName: string
  onOpenChange: (open: boolean) => void
  onSave: (filename: string) => void
}) {
  const [name, setName] = useState(defaultName)

  useEffect(() => {
    if (open) setName(defaultName)
  }, [open, defaultName])

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const filename = name.trim()
    if (!filename) return
    onSave(filename)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>保存文件</DialogTitle>
            <DialogDescription>
              输入保存的文件名；缺少扩展名时会自动补全原始扩展名。
              服务器上的文件已保存在任务显示的目录中，这里会通过浏览器另存一份。
            </DialogDescription>
          </DialogHeader>
          <Input
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={defaultName}
            autoFocus
          />
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" disabled={!name.trim()}>
              <Download className="size-4" />
              保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function HistoryRow({
  record,
  onOpenFolder,
  onRemove,
}: {
  record: HistoryRecord
  onOpenFolder: (record: HistoryRecord) => void
  onRemove: (record: HistoryRecord) => void
}) {
  const detail = [
    record.format_label,
    record.size ? formatBytes(record.size) : null,
    new Date(record.finished_at * 1000).toLocaleString(),
  ]
    .filter(Boolean)
    .join(" · ")

  return (
    <Card>
      <CardContent className="space-y-2 p-3">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <p className="truncate text-sm font-medium">
              {record.title ?? record.filename}
            </p>
            <p className="truncate text-xs text-muted-foreground">{detail}</p>
            <p
              title={record.filepath}
              className="flex items-center gap-1 text-xs text-muted-foreground"
            >
              <FolderOpen className="size-3 shrink-0" />
              <span className="truncate">{record.save_dir}</span>
            </p>
          </div>
          <Badge
            variant={record.file_exists ? "secondary" : "outline"}
            className="shrink-0"
          >
            {record.file_exists ? "文件存在" : "文件已删除"}
          </Badge>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button
            size="sm"
            variant="outline"
            onClick={() => onOpenFolder(record)}
          >
            <FolderOpen className="size-4" />
            打开目录
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => onRemove(record)}
          >
            <Trash2 className="size-4" />
            删除记录
          </Button>
        </div>
      </CardContent>
    </Card>
  )
}
