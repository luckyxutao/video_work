import { useCallback, useEffect, useRef, useState } from "react"
import {
  AlertTriangle,
  Download,
  FileText,
  Languages,
  Loader2,
  RefreshCw,
  Upload,
  X,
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
import { Input } from "@/components/ui/input"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { api, formatBytes } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { SubtitleJobSnapshot, SubtitleJobStatus } from "@/types"

const ACCEPTED_EXTS = [".srt", ".vtt", ".ass", ".ssa"]
const MAX_FILE_BYTES = 5 * 1024 * 1024
const JOB_STORAGE_KEY = "video-work:subtitle-job"
const TERMINAL_STATUSES: SubtitleJobStatus[] = [
  "finished",
  "error",
  "cancelled",
]

const TARGET_OPTIONS = [
  { value: "zh-CN", label: "简体中文" },
  { value: "zh-TW", label: "繁体中文" },
  { value: "en", label: "English" },
  { value: "ja", label: "日本語" },
  { value: "ko", label: "한국어" },
]

const STATUS_META: Record<
  SubtitleJobStatus,
  { label: string; variant: "default" | "secondary" | "destructive" | "outline" }
> = {
  queued: { label: "排队中", variant: "outline" },
  translating: { label: "翻译中", variant: "secondary" },
  finished: { label: "已完成", variant: "default" },
  error: { label: "失败", variant: "destructive" },
  cancelled: { label: "已取消", variant: "outline" },
}

function readStored(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Ignore storage failures (private mode etc.)
  }
}

export function SubtitleTranslatorPage() {
  const [file, setFile] = useState<File | null>(null)
  const [model, setModel] = useState(() =>
    readStored("video-work:subtitle-model", ""),
  )
  const [target, setTarget] = useState(() =>
    readStored("video-work:subtitle-target", "zh-CN"),
  )
  const [bilingual, setBilingual] = useState(
    () => readStored("video-work:subtitle-bilingual", "0") === "1",
  )
  const [models, setModels] = useState<string[]>([])
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [loadingModels, setLoadingModels] = useState(false)
  const [starting, setStarting] = useState(false)
  const [job, setJob] = useState<SubtitleJobSnapshot | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const streamRef = useRef<EventSource | null>(null)

  const active = job !== null && !TERMINAL_STATUSES.includes(job.status)
  const finished = job?.status === "finished"

  useEffect(() => store("video-work:subtitle-model", model), [model])
  useEffect(() => store("video-work:subtitle-target", target), [target])
  useEffect(
    () => store("video-work:subtitle-bilingual", bilingual ? "1" : "0"),
    [bilingual],
  )

  const refreshModels = useCallback(async () => {
    setLoadingModels(true)
    try {
      const data = await api.subtitleModels()
      setModels(data.models)
      setModelsError(null)
      setModel((current) => {
        if (current.trim()) return current
        return (
          data.models.find((name) => name === data.default) ??
          data.models.find((name) => name.includes("mt")) ??
          data.models[0] ??
          data.default
        )
      })
    } catch (error) {
      setModelsError(
        error instanceof Error ? error.message : "无法读取 Ollama 模型列表",
      )
    } finally {
      setLoadingModels(false)
    }
  }, [])

  useEffect(() => {
    void refreshModels()
  }, [refreshModels])

  useEffect(() => {
    const stream = streamRef
    return () => {
      stream.current?.close()
      stream.current = null
    }
  }, [])

  const watchJob = useCallback((id: string) => {
    streamRef.current?.close()
    const source = new EventSource(`/api/subtitles/jobs/${id}/events`)
    streamRef.current = source

    source.onmessage = (event) => {
      const snapshot = JSON.parse(event.data) as SubtitleJobSnapshot
      setJob(snapshot)
      if (TERMINAL_STATUSES.includes(snapshot.status)) {
        source.close()
        if (streamRef.current === source) streamRef.current = null
        if (snapshot.status === "finished") {
          toast.success("字幕翻译完成", {
            description: snapshot.result_filename ?? undefined,
          })
        } else if (snapshot.status === "error") {
          toast.error("翻译失败", {
            description: snapshot.error ?? undefined,
          })
        }
      }
    }

    source.onerror = () => {
      source.close()
      if (streamRef.current === source) streamRef.current = null
    }
  }, [])

  useEffect(() => {
    const stored = readStored(JOB_STORAGE_KEY, "")
    if (!stored) return
    let disposed = false
    api
      .getSubtitleJob(stored)
      .then((snapshot) => {
        if (disposed) return
        if (snapshot.status === "error" || snapshot.status === "cancelled") {
          store(JOB_STORAGE_KEY, "")
          return
        }
        setJob(snapshot)
        if (!TERMINAL_STATUSES.includes(snapshot.status)) {
          watchJob(snapshot.id)
        }
      })
      .catch(() => store(JOB_STORAGE_KEY, ""))
    return () => {
      disposed = true
    }
  }, [watchJob])

  function pickFile(next: File | null) {
    if (!next || active) return
    const dot = next.name.lastIndexOf(".")
    const ext = dot >= 0 ? next.name.slice(dot).toLowerCase() : ""
    if (!ACCEPTED_EXTS.includes(ext)) {
      toast.error("仅支持 SRT、VTT、ASS、SSA 字幕文件")
      return
    }
    if (next.size > MAX_FILE_BYTES) {
      toast.error("字幕文件过大（上限 5 MB）")
      return
    }
    setFile(next)
  }

  async function handleStart() {
    if (!file) {
      toast.error("请先选择字幕文件")
      return
    }
    if (!model.trim()) {
      toast.error("请填写 Ollama 模型名称")
      return
    }
    setStarting(true)
    const previous = job
    try {
      const snapshot = await api.createSubtitleJob({
        file,
        model: model.trim(),
        target_language: target,
        bilingual,
      })
      setJob(snapshot)
      watchJob(snapshot.id)
      store(JOB_STORAGE_KEY, snapshot.id)
      if (previous) {
        void api.removeSubtitleJob(previous.id).catch(() => undefined)
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "创建翻译任务失败")
    } finally {
      setStarting(false)
    }
  }

  async function handleCancel() {
    if (!job) return
    try {
      await api.cancelSubtitleJob(job.id)
      toast("已请求取消", { description: "当前批次完成后停止" })
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "取消失败")
    }
  }

  function handleReset() {
    if (job && TERMINAL_STATUSES.includes(job.status)) {
      void api.removeSubtitleJob(job.id).catch(() => undefined)
    }
    streamRef.current?.close()
    streamRef.current = null
    store(JOB_STORAGE_KEY, "")
    setJob(null)
    setFile(null)
  }

  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Languages className="size-4" />
            字幕翻译
          </CardTitle>
          <CardDescription>
            上传字幕文件，用本机 Ollama 模型翻译，输出兼容 PotPlayer 的 SRT 文件
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              if (!active) inputRef.current?.click()
            }}
            onKeyDown={(event) => {
              if (!active && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault()
                inputRef.current?.click()
              }
            }}
            onDragOver={(event) => {
              event.preventDefault()
              if (!active) setDragOver(true)
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(event) => {
              event.preventDefault()
              setDragOver(false)
              pickFile(event.dataTransfer.files?.[0] ?? null)
            }}
            className={cn(
              "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-8 text-center transition-colors outline-none",
              dragOver
                ? "border-primary bg-primary/5"
                : "hover:border-primary/60 hover:bg-muted/40",
              file && "border-solid",
              active && "pointer-events-none opacity-60",
            )}
          >
            <input
              ref={inputRef}
              type="file"
              accept={ACCEPTED_EXTS.join(",")}
              className="hidden"
              disabled={active}
              onChange={(event) => {
                pickFile(event.target.files?.[0] ?? null)
                event.target.value = ""
              }}
            />
            {file ? (
              <>
                <FileText className="size-6 text-muted-foreground" />
                <p className="text-sm font-medium">{file.name}</p>
                <p className="text-xs text-muted-foreground">
                  {formatBytes(file.size)} · 点击更换文件
                </p>
              </>
            ) : (
              <>
                <Upload className="size-6 text-muted-foreground" />
                <p className="text-sm font-medium">拖入字幕文件，或点击选择</p>
                <p className="text-xs text-muted-foreground">
                  支持 SRT / VTT / ASS / SSA，统一输出 SRT
                </p>
              </>
            )}
          </div>

          {file && !active && (
            <div className="flex justify-end">
              <Button variant="ghost" size="sm" onClick={() => setFile(null)}>
                <X className="size-3.5" />
                移除文件
              </Button>
            </div>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor="subtitle-model"
                className="text-xs font-medium text-muted-foreground"
              >
                Ollama 模型
              </label>
              <div className="flex gap-2">
                <Input
                  id="subtitle-model"
                  list="ollama-subtitle-models"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="hy-mt3:1.8b"
                  className="font-mono text-xs"
                  spellCheck={false}
                  disabled={active}
                />
                <datalist id="ollama-subtitle-models">
                  {models.map((name) => (
                    <option key={name} value={name} />
                  ))}
                </datalist>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  onClick={() => void refreshModels()}
                  disabled={loadingModels || active}
                  title="刷新模型列表"
                >
                  {loadingModels ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <RefreshCw className="size-4" />
                  )}
                </Button>
              </div>
              {modelsError ? (
                <p className="text-xs text-destructive">
                  无法读取模型列表：{modelsError}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {models.length > 0
                    ? `本机已安装 ${models.length} 个模型，可直接输入其他模型名`
                    : "未读取到已安装模型"}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-muted-foreground">
                目标语言
              </label>
              <Select
                value={target}
                onValueChange={setTarget}
                disabled={active}
              >
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {TARGET_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="flex items-center gap-2 pt-1.5">
                <Switch
                  id="subtitle-bilingual"
                  checked={bilingual}
                  onCheckedChange={setBilingual}
                  disabled={active}
                />
                <label
                  htmlFor="subtitle-bilingual"
                  className="text-xs text-muted-foreground"
                >
                  双语字幕（原文 + 译文）
                </label>
              </div>
            </div>
          </div>

          <Button
            className="w-full"
            onClick={() => void handleStart()}
            disabled={!file || !model.trim() || starting || active}
          >
            {starting || active ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <Languages className="size-4" />
            )}
            {active ? "翻译中…" : "开始翻译"}
          </Button>
        </CardContent>
      </Card>

      {job && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between gap-3">
              <CardTitle className="text-sm">翻译进度</CardTitle>
              <Badge variant={STATUS_META[job.status].variant}>
                {STATUS_META[job.status].label}
              </Badge>
            </div>
            <CardDescription className="truncate">
              {job.filename} · {job.model}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Progress value={finished ? 100 : job.percent} />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>
                {finished
                  ? `共 ${job.total} 条字幕`
                  : `${job.translated} / ${job.total} 条`}
              </span>
              <span>
                {Math.round(finished ? 100 : job.percent)}%
              </span>
            </div>

            {job.warning && (
              <p className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                {job.warning}
              </p>
            )}

            {job.error && (
              <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-sm text-destructive">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                <p className="whitespace-pre-wrap">{job.error}</p>
              </div>
            )}

            <div className="flex flex-wrap justify-end gap-2">
              {active && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void handleCancel()}
                >
                  <X className="size-4" />
                  取消
                </Button>
              )}
              {finished && job.result_filename && (
                <Button asChild>
                  <a
                    href={api.subtitleFileUrl(job.id)}
                    download={job.result_filename}
                  >
                    <Download className="size-4" />
                    下载 {job.result_filename}
                  </a>
                </Button>
              )}
              {TERMINAL_STATUSES.includes(job.status) && (
                <Button variant="ghost" size="sm" onClick={handleReset}>
                  <RefreshCw className="size-4" />
                  翻译新文件
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </>
  )
}
