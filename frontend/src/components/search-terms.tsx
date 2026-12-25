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
  Check,
  ClipboardPaste,
  Download,
  History,
  ListTodo,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { TodoListPanel } from "@/components/todo-list"
import { ApiError, api } from "@/lib/api"
import { cn } from "@/lib/utils"
import type {
  PasteItemStatus,
  PastePreviewResponse,
  SearchTerm,
  SearchTermListResponse,
  TermSourceKind,
} from "@/types"

type SortKey = "similar" | "name" | "recent_used"
type SourceFilter = "all" | TermSourceKind
type CopyTarget = { id: string; term: string }
type ColumnCount = 3 | 4 | 5 | 6

const COLUMN_STORAGE_KEY = "search-terms-columns"
const OPEN_URL_STORAGE_KEY = "search-terms-open-url"
const GRID_COLUMNS: Record<ColumnCount, string> = {
  3: "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
  4: "grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4",
  5: "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5",
  6: "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6",
}

function readOpenUrlTemplate(): string {
  try {
    return window.localStorage.getItem(OPEN_URL_STORAGE_KEY) ?? ""
  } catch {
    return ""
  }
}

function buildSearchUrl(template: string, term: string): string | null {
  const raw = template.trim()
  if (!raw) return null
  const encoded = encodeURIComponent(term)
  let url = raw
  if (raw.includes("{keyword}")) {
    url = raw.split("{keyword}").join(encoded)
  } else if (raw.includes("%s")) {
    url = raw.split("%s").join(encoded)
  } else if (/[?&=]$/.test(raw)) {
    url = `${raw}${encoded}`
  } else {
    url = `${raw}${raw.includes("?") ? "&" : "?"}q=${encoded}`
  }
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.toString()
  } catch {
    return null
  }
}

function readColumnCount(): ColumnCount {
  try {
    const raw = window.localStorage.getItem(COLUMN_STORAGE_KEY)
    if (raw === "3" || raw === "4" || raw === "5" || raw === "6") {
      return Number(raw) as ColumnCount
    }
  } catch {
    // ignore storage errors
  }
  return 5
}

const SOURCE_ORDER: TermSourceKind[] = ["manual", "paste", "analysis"]
const SOURCE_META: Record<
  TermSourceKind,
  { label: string; dot: string; className: string }
> = {
  manual: {
    label: "手动输入",
    dot: "#5b82c4",
    className:
      "border-transparent bg-white/60 text-slate-600 ring-1 ring-inset ring-black/[0.05] dark:bg-white/10 dark:text-slate-300",
  },
  paste: {
    label: "批量粘贴",
    dot: "#4a9e8c",
    className:
      "border-transparent bg-white/60 text-slate-600 ring-1 ring-inset ring-black/[0.05] dark:bg-white/10 dark:text-slate-300",
  },
  analysis: {
    label: "分析导入",
    dot: "#c4923f",
    className:
      "border-transparent bg-white/60 text-slate-600 ring-1 ring-inset ring-black/[0.05] dark:bg-white/10 dark:text-slate-300",
  },
}

const PASTE_STATUS_META: Record<
  PasteItemStatus,
  { label: string; className: string }
> = {
  new: { label: "新增", className: "bg-emerald-100 text-emerald-700" },
  existing: {
    label: "已存在 · 过滤",
    className: "bg-slate-100 text-slate-600",
  },
  duplicate: { label: "重复忽略", className: "bg-muted text-muted-foreground" },
  archived: { label: "已归档", className: "bg-amber-100 text-amber-800" },
  invalid: { label: "无效", className: "bg-red-100 text-red-700" },
}

const MAX_TERM_LEN = 50

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const textarea = document.createElement("textarea")
      textarea.value = text
      textarea.style.position = "fixed"
      textarea.style.opacity = "0"
      document.body.appendChild(textarea)
      textarea.select()
      const ok = document.execCommand("copy")
      textarea.remove()
      return ok
    } catch {
      return false
    }
  }
}

function formatBackupTime(ts: number): string {
  const date = new Date(ts * 1000)
  const mm = String(date.getMonth() + 1).padStart(2, "0")
  const dd = String(date.getDate()).padStart(2, "0")
  const hh = String(date.getHours()).padStart(2, "0")
  const mi = String(date.getMinutes()).padStart(2, "0")
  return `${date.getFullYear()}-${mm}-${dd} ${hh}:${mi}`
}

function backupAgeLabel(ts: number): string {
  const days = Math.floor((Date.now() / 1000 - ts) / 86400)
  if (days <= 0) return "今天"
  return `${days} 天前`
}

function formatWhen(ts: number | null): string {
  if (!ts) return "—"
  const date = new Date(ts * 1000)
  const now = new Date()
  const mm = String(date.getMonth() + 1).padStart(2, "0")
  const dd = String(date.getDate()).padStart(2, "0")
  const hh = String(date.getHours()).padStart(2, "0")
  const mi = String(date.getMinutes()).padStart(2, "0")
  return date.getFullYear() === now.getFullYear()
    ? `${mm}-${dd} ${hh}:${mi}`
    : `${date.getFullYear()}-${mm}-${dd}`
}

function formatCount(value: number): string {
  const trim = (num: number) => num.toFixed(1).replace(/\.0$/, "")
  if (value >= 10000) return `${trim(value / 10000)}w`
  if (value >= 1000) return `${trim(value / 1000)}k`
  return String(value)
}

// --- Card heat palette (pastel, usage-based) --------------------------------

// 单色浅色热度色阶（暖橙 / 杏色，平涂无渐变，由浅到深，接近 VS Code 侧栏选中的暖橙色）。
const CARD_HEAT_RAMP = [
  "#fff5ea",
  "#ffe8d2",
  "#ffd9b5",
  "#ffc898",
  "#fbb67c",
  "#f4a261",
]
const CARD_HEAT_GRADIENT = `linear-gradient(90deg, ${CARD_HEAT_RAMP.join(", ")})`

// 对数色阶：t = ln(1 + 次数) / ln(1 + 最大次数)，再映射到单色浅绿色阶。
// 取对数压缩长尾，1 次、4 次、16 次能拉开明显深浅，同时不会被最高次数“拉平”。
function cardHeatColor(useCount: number, maxCount: number): string | null {
  if (useCount <= 0 || maxCount <= 0) return null
  const t = Math.log1p(useCount) / Math.log1p(maxCount)
  const index = Math.min(
    CARD_HEAT_RAMP.length - 1,
    Math.max(0, Math.floor(t * CARD_HEAT_RAMP.length)),
  )
  return CARD_HEAT_RAMP[index]
}

// --- Similarity grouping ---------------------------------------------------

function termBigrams(text: string): Set<string> {
  const compact = text.replace(/\s+/g, "")
  const grams = new Set<string>()
  if (compact.length < 2) return grams
  for (let i = 0; i < compact.length - 1; i += 1) {
    grams.add(compact.slice(i, i + 2))
  }
  return grams
}

// 相似词挨在一起：包含关系（如“手机 / 手机壳”）或共享任意二字词
// （如“苹果手机 / 苹果电脑”共享“苹果”，“高清视频 / 视频下载”共享“视频”）。
// 组内用加权贪心排序：优先把与已排词共享度最高的词放进来，并让只与某个
// 核心词相关的词（如“苹果”之于“苹果手机”）紧贴在它旁边，避免共享同一关键词
// 的一批词被其他无关词打散；组间按组内名称最小的词排序。
function orderSimilarityCluster(
  members: number[],
  neighbors: Map<number, number>[],
  terms: SearchTerm[],
): number[] {
  if (members.length <= 1) return members
  const memberSet = new Set(members)
  const degree = (index: number) => {
    let sum = 0
    for (const [other, weight] of neighbors[index]) {
      if (memberSet.has(other)) sum += weight
    }
    return sum
  }
  let start = members[0]
  let startDegree = -1
  for (const index of members) {
    const value = degree(index)
    if (
      value > startDegree ||
      (value === startDegree &&
        terms[index].term.localeCompare(terms[start].term, "zh-CN") < 0)
    ) {
      start = index
      startDegree = value
    }
  }
  const ordered = [start]
  const remaining = new Set(members)
  remaining.delete(start)
  while (remaining.size > 0) {
    let best = -1
    let bestPlaced = -1
    let bestLast = -1
    const last = ordered[ordered.length - 1]
    for (const index of remaining) {
      let toPlaced = 0
      const map = neighbors[index]
      for (const [other, weight] of map) {
        if (!remaining.has(other)) toPlaced += weight
      }
      const toLast = map.get(last) ?? 0
      if (
        toPlaced > bestPlaced ||
        (toPlaced === bestPlaced && toLast > bestLast) ||
        (toPlaced === bestPlaced &&
          toLast === bestLast &&
          (best === -1 ||
            terms[index].term.localeCompare(terms[best].term, "zh-CN") < 0))
      ) {
        best = index
        bestPlaced = toPlaced
        bestLast = toLast
      }
    }
    if (best === -1) break
    remaining.delete(best)
    ordered.push(best)
  }
  return ordered
}

function sortBySimilarity(terms: SearchTerm[]): SearchTerm[] {
  const n = terms.length
  if (n <= 1) return [...terms]
  const parent = Array.from({ length: n }, (_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (parent[root] !== root) root = parent[root]
    let cursor = index
    while (parent[cursor] !== cursor) {
      const next = parent[cursor]
      parent[cursor] = root
      cursor = next
    }
    return root
  }
  const union = (a: number, b: number) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent[rb] = ra
  }

  const keys = terms.map((term) =>
    (term.norm_term || term.term).toLowerCase().replace(/\s+/g, " "),
  )
  const grams = keys.map(termBigrams)
  const neighbors: Map<number, number>[] = Array.from(
    { length: n },
    () => new Map<number, number>(),
  )
  const addEdge = (a: number, b: number, weight: number) => {
    if (a === b) return
    const current = neighbors[a].get(b) ?? 0
    if (weight > current) {
      neighbors[a].set(b, weight)
      neighbors[b].set(a, weight)
    }
  }

  // 共享二字词：统计每对词共享的 bigram 数
  const gramIndex = new Map<string, number[]>()
  grams.forEach((set, index) => {
    for (const gram of set) {
      const bucket = gramIndex.get(gram)
      if (bucket) bucket.push(index)
      else gramIndex.set(gram, [index])
    }
  })
  const pairShared = new Map<string, number>()
  for (const bucket of gramIndex.values()) {
    if (bucket.length < 2) continue
    for (let a = 0; a < bucket.length; a += 1) {
      for (let b = a + 1; b < bucket.length; b += 1) {
        const left = Math.min(bucket[a], bucket[b])
        const right = Math.max(bucket[a], bucket[b])
        const pairKey = `${left}:${right}`
        pairShared.set(pairKey, (pairShared.get(pairKey) ?? 0) + 1)
      }
    }
  }
  for (const [pairKey, shared] of pairShared) {
    if (shared <= 0) continue
    const [left, right] = pairKey.split(":").map(Number)
    union(left, right)
    addEdge(left, right, shared)
  }

  // 包含关系：通过子串查表找出「某词是另一个词的子串」
  const keyIndex = new Map<string, number[]>()
  keys.forEach((key, index) => {
    if (!key) return
    const bucket = keyIndex.get(key)
    if (bucket) bucket.push(index)
    else keyIndex.set(key, [index])
  })
  keys.forEach((key, index) => {
    if (!key) return
    for (let start = 0; start < key.length; start += 1) {
      for (let end = start + 1; end <= key.length; end += 1) {
        if (start === 0 && end === key.length) continue
        const sub = key.slice(start, end).trim()
        if (!sub) continue
        const hits = keyIndex.get(sub)
        if (!hits) continue
        for (const hit of hits) {
          if (hit === index) continue
          union(index, hit)
          addEdge(index, hit, 2)
        }
      }
    }
  })

  const groups = new Map<number, number[]>()
  for (let index = 0; index < n; index += 1) {
    const root = find(index)
    const group = groups.get(root)
    if (group) group.push(index)
    else groups.set(root, [index])
  }
  const clusters = Array.from(groups.values())
    .map((members) => {
      let minName = terms[members[0]].term
      for (const index of members) {
        const name = terms[index].term
        if (name.localeCompare(minName, "zh-CN") < 0) minName = name
      }
      return {
        ordered: orderSimilarityCluster(members, neighbors, terms),
        minName,
      }
    })
    .sort((a, b) => a.minName.localeCompare(b.minName, "zh-CN"))
  return clusters.flatMap((cluster) =>
    cluster.ordered.map((index) => terms[index]),
  )
}

// --- Page ------------------------------------------------------------------

function FilterPill({
  active,
  label,
  disabled = false,
  onClick,
}: {
  active: boolean
  label: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        "rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-background text-muted-foreground hover:text-foreground",
        disabled &&
          "cursor-not-allowed opacity-50 hover:text-muted-foreground",
      )}
    >
      {label}
    </button>
  )
}

function TermRow({
  term,
  highlighted,
  maxUseCount,
  openMode,
  onCopy,
  onEdit,
  onDelete,
}: {
  term: SearchTerm
  highlighted: boolean
  maxUseCount: number
  openMode: boolean
  onCopy: (term: SearchTerm) => void
  onEdit: (term: SearchTerm) => void
  onDelete: (term: SearchTerm) => void
}) {
  const heat = cardHeatColor(term.use_count, maxUseCount)
  const noteColor = heat ? "text-slate-600/80" : "text-slate-400"
  const iconColor = heat
    ? "text-slate-500/80 hover:bg-white/70 hover:text-slate-800"
    : "text-slate-400 hover:bg-muted hover:text-slate-700"
  const deleteColor = heat
    ? "text-slate-500/80 hover:bg-red-50/80 hover:text-red-600"
    : "text-slate-400 hover:bg-red-50 hover:text-red-600"
  return (
    <div
      id={`term-row-${term.id}`}
      role="button"
      tabIndex={0}
      onClick={() => onCopy(term)}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onCopy(term)
        }
      }}
      className={cn(
        "group relative flex h-9 cursor-pointer items-center gap-2 rounded-xl border bg-card px-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-200 outline-none hover:-translate-y-px hover:shadow-[0_8px_18px_-10px_rgba(15,23,42,0.22)] focus-visible:ring-2 focus-visible:ring-ring",
        heat && "border-black/[0.06]",
        highlighted &&
          "border-primary/60 bg-accent/70 ring-1 ring-primary/40",
      )}
      style={heat && !highlighted ? { backgroundColor: heat } : undefined}
    >
      <span
        title={`${term.term}\n${openMode ? "点击打开链接" : "点击复制该词"}`}
        className="min-w-0 shrink truncate text-left text-sm font-medium"
      >
        {term.term}
      </span>
      {term.note ? (
        <span
          title={term.note}
          className={cn("min-w-0 flex-1 truncate text-xs", noteColor)}
        >
          {term.note.replace(/\s+/g, " ")}
        </span>
      ) : (
        <span className="min-w-0 flex-1" />
      )}
      <span className="-mr-1 hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
        <Button
          size="icon"
          variant="ghost"
          className={cn("size-6", iconColor)}
          title="编辑"
          aria-label={`编辑 ${term.term}`}
          onClick={(event) => {
            event.stopPropagation()
            onEdit(term)
          }}
        >
          <Pencil className="size-3.5" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className={cn("size-6", deleteColor)}
          title="彻底删除"
          aria-label={`删除 ${term.term}`}
          onClick={(event) => {
            event.stopPropagation()
            onDelete(term)
          }}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </span>
      {term.use_count > 0 && (
        <span
          className="pointer-events-none absolute -top-1.5 -right-1.5 rounded-full bg-white/95 px-1.5 py-px text-[10px] leading-4 font-semibold text-slate-600 tabular-nums shadow-sm ring-1 ring-black/[0.06]"
          title={`累计使用 ${term.use_count} 次 · 最近使用 ${formatWhen(
            term.last_used_at,
          )}`}
        >
          {formatCount(term.use_count)}
        </span>
      )}
    </div>
  )
}

export function SearchTermsPage({ active }: { active?: boolean }) {
  const [tab, setTab] = useState<"terms" | "todos">("terms")
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">搜索词管理</h2>
          <p className="text-xs text-muted-foreground">
            {tab === "terms"
              ? "集中保存用过的搜索词，点击词条即复制或打开链接，并记录使用次数；时间久了也不怕忘。"
              : "记录待办事项，支持勾选完成、截止日期与备注；数据与搜索词保存在一起。"}
          </p>
        </div>
        <div
          className="flex items-center rounded-md border p-0.5"
          role="tablist"
          aria-label="搜索词模块"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "terms"}
            onClick={() => setTab("terms")}
            className={cn(
              "flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors",
              tab === "terms"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <Search className="size-3.5" />
            搜索词
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "todos"}
            onClick={() => setTab("todos")}
            className={cn(
              "flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition-colors",
              tab === "todos"
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <ListTodo className="size-3.5" />
            TodoList
          </button>
        </div>
      </div>
      <div className={cn(tab !== "terms" && "hidden")}>
        <SearchTermsPanel active={Boolean(active) && tab === "terms"} />
      </div>
      <div className={cn(tab !== "todos" && "hidden")}>
        <TodoListPanel active={Boolean(active) && tab === "todos"} />
      </div>
    </div>
  )
}

function SearchTermsPanel({ active }: { active?: boolean }) {
  const [data, setData] = useState<SearchTermListResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [search, setSearch] = useState("")
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all")
  const [sort, setSort] = useState<SortKey>("similar")
  const [columns, setColumns] = useState<ColumnCount>(readColumnCount)
  const [urlTemplate, setUrlTemplate] = useState<string>(readOpenUrlTemplate)
  const [highlightId, setHighlightId] = useState<string | null>(null)

  function changeUrlTemplate(next: string) {
    setUrlTemplate(next)
    try {
      window.localStorage.setItem(OPEN_URL_STORAGE_KEY, next)
    } catch {
      // ignore storage errors
    }
  }

  function changeColumns(next: ColumnCount) {
    setColumns(next)
    try {
      window.localStorage.setItem(COLUMN_STORAGE_KEY, String(next))
    } catch {
      // ignore storage errors
    }
  }

  const [formOpen, setFormOpen] = useState(false)
  const [editingTerm, setEditingTerm] = useState<SearchTerm | null>(null)
  const [pasteOpen, setPasteOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<SearchTerm | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [backupStatus, setBackupStatus] = useState<{
    last_backup_at: number | null
    interval_days: number
    due: boolean
  } | null>(null)

  const searchRef = useRef<HTMLInputElement>(null)
  const lastCountedRef = useRef<Map<string, number>>(new Map())
  const highlightTimerRef = useRef<number | null>(null)

  const refreshAll = useCallback(async () => {
    const [listResult, statusResult] = await Promise.allSettled([
      api.listSearchTerms(),
      api.getSearchTermsBackupStatus(),
    ])
    if (listResult.status === "fulfilled") {
      setData(listResult.value)
      setLoadError(null)
    } else {
      setLoadError(errorMessage(listResult.reason, "加载搜索词失败"))
    }
    if (statusResult.status === "fulfilled") {
      setBackupStatus(statusResult.value)
    }
    setLoading(false)
  }, [])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(() => {
    if (active) searchRef.current?.focus({ preventScroll: true })
  }, [active])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current)
      }
    }
  }, [])

  const recordUse = useCallback(
    async (target: CopyTarget): Promise<number | null> => {
      const now = Date.now()
      const last = lastCountedRef.current.get(target.id) ?? 0
      if (now - last < 1000) return null
      lastCountedRef.current.set(target.id, now)
      try {
        const result = await api.useSearchTerm(target.id)
        setData((previous) =>
          previous
            ? {
                ...previous,
                terms: previous.terms.map((item) =>
                  item.id === result.term.id ? result.term : item,
                ),
              }
            : previous,
        )
        return result.today_count
      } catch (error) {
        lastCountedRef.current.delete(target.id)
        toast.error(errorMessage(error, "记录使用次数失败"))
        return null
      }
    },
    [],
  )

  const handleCopyTerm = useCallback(
    async (target: CopyTarget) => {
      const ok = await copyToClipboard(target.term)
      if (!ok) {
        toast.error("复制失败，请手动复制")
        return
      }
      const todayCount = await recordUse(target)
      toast.success(
        `已复制「${target.term}」`,
        todayCount != null
          ? { description: `今日已使用 ${todayCount} 次` }
          : undefined,
      )
    },
    [recordUse],
  )

  const handleOpenTerm = useCallback(
    async (term: SearchTerm) => {
      const template = urlTemplate.trim()
      if (!template) {
        await handleCopyTerm(term)
        return
      }
      const url = buildSearchUrl(template, term.term)
      if (!url) {
        toast.error("链接模板格式不正确", {
          description:
            "请输入 https:// 开头的链接，可用 {keyword} 表示搜索词，例如 https://www.google.com/search?q={keyword}",
        })
        return
      }
      window.open(url, "_blank", "noopener,noreferrer")
      const todayCount = await recordUse(term)
      toast.success(
        `已打开「${term.term}」`,
        todayCount != null
          ? { description: `今日已使用 ${todayCount} 次` }
          : undefined,
      )
    },
    [urlTemplate, handleCopyTerm, recordUse],
  )

  const reload = useCallback(() => refreshAll(), [refreshAll])

  function handleExport() {
    const link = document.createElement("a")
    link.href = api.exportSearchTermsUrl()
    link.rel = "noopener"
    document.body.appendChild(link)
    link.click()
    link.remove()
    const now = Date.now() / 1000
    setBackupStatus((previous) => ({
      last_backup_at: now,
      interval_days: previous?.interval_days ?? 7,
      due: false,
    }))
    toast.success("已开始下载搜索词备份")
  }

  function openCreate() {
    setEditingTerm(null)
    setFormOpen(true)
  }

  function openEdit(term: SearchTerm) {
    setEditingTerm(term)
    setFormOpen(true)
  }

  function handleLocate(existingId: string, termText: string) {
    setSearch(termText)
    setSourceFilter("all")
    setHighlightId(existingId)
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current)
    }
    highlightTimerRef.current = window.setTimeout(
      () => setHighlightId(null),
      2500,
    )
    window.setTimeout(() => {
      document
        .getElementById(`term-row-${existingId}`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" })
    }, 60)
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await api.deleteSearchTerm(deleteTarget.id)
      toast.success("已删除", { description: deleteTarget.term })
      setDeleteTarget(null)
      await reload()
    } catch (error) {
      toast.error(errorMessage(error, "删除失败"))
    } finally {
      setDeleting(false)
    }
  }

  async function confirmResetUsage() {
    if (resetting) return
    setResetting(true)
    try {
      const result = await api.resetSearchTermUsage()
      toast.success("使用数据已重置", {
        description: result.total_count
          ? `已清空 ${result.total_count} 次使用记录`
          : "原本就没有使用记录",
      })
      setResetOpen(false)
      lastCountedRef.current.clear()
      await reload()
    } catch (error) {
      toast.error(errorMessage(error, "重置失败"))
    } finally {
      setResetting(false)
    }
  }

  const activeTerms = useMemo(
    () => data?.terms.filter((term) => term.archived_at === null) ?? [],
    [data],
  )
  // 相似度只跟词条文本有关：只在增删改词条时重算排序（只存 id 顺序），
  // 点击导致的次数变化仍取最新的词条数据，避免卡片上的用量停留在旧值。
  const similarityKey = useMemo(
    () =>
      activeTerms
        .map((term) => `${term.id}:${term.norm_term}`)
        .join("\u0001"),
    [activeTerms],
  )
  const similarOrder = useMemo(
    () => sortBySimilarity(activeTerms).map((term) => term.id),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [similarityKey],
  )
  const similarTerms = useMemo(() => {
    const byId = new Map(activeTerms.map((term) => [term.id, term]))
    return similarOrder.flatMap((id) => {
      const term = byId.get(id)
      return term ? [term] : []
    })
  }, [similarOrder, activeTerms])

  const filteredTerms = useMemo(() => {
    if (!data) return []
    const query = search.trim().toLowerCase()
    const base = sort === "similar" ? similarTerms : activeTerms
    const filtered = base.filter((term) => {
      if (sourceFilter !== "all" && !term.sources.includes(sourceFilter)) {
        return false
      }
      if (!query) return true
      return `${term.term}\n${term.note}`.toLowerCase().includes(query)
    })
    if (sort === "similar") return filtered
    const sorted = [...filtered]
    sorted.sort((a, b) => {
      if (sort === "recent_used") {
        const at = a.last_used_at ?? -1
        const bt = b.last_used_at ?? -1
        if (bt !== at) return bt - at
      }
      return a.term.localeCompare(b.term, "zh-CN")
    })
    return sorted
  }, [data, activeTerms, similarTerms, search, sourceFilter, sort])

  const maxUseCount = useMemo(
    () => activeTerms.reduce((max, term) => Math.max(max, term.use_count), 0),
    [activeTerms],
  )

  const hasTerms = Boolean(data && data.terms.length > 0)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button onClick={openCreate}>
          <Plus className="size-4" />
          手动新增
        </Button>
        <Button variant="outline" onClick={() => setPasteOpen(true)}>
          <ClipboardPaste className="size-4" />
          批量粘贴
        </Button>
        <Button variant="outline" onClick={handleExport}>
          <Download className="size-4" />
          导出备份
        </Button>
        <Button
          variant="outline"
          disabled
          title="后续版本支持：导入关键词分析结果"
        >
          <Upload className="size-4" />
          导入分析数据
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => setResetOpen(true)}
          title="清空所有搜索词的使用次数与最近使用时间"
        >
          <RotateCcw className="size-3.5" />
          重置使用数据
        </Button>
        <Button
          variant="ghost"
          size="icon"
          onClick={() => void refreshAll()}
          title="刷新"
          aria-label="刷新"
        >
          <RefreshCw className="size-4" />
        </Button>
      </div>

      {backupStatus &&
        (backupStatus.due ? (
          <div className="flex items-start gap-2 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <p>
              {backupStatus.last_backup_at
                ? `搜索词已超过 ${backupStatus.interval_days} 天未备份（上次备份：${formatBackupTime(backupStatus.last_backup_at)}），建议点击「导出备份」保存一份。`
                : "还没有备份过搜索词，建议每周点击「导出备份」保存一份。"}
            </p>
          </div>
        ) : (
          backupStatus.last_backup_at !== null && (
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <History className="size-3.5" />
              最近备份：{formatBackupTime(backupStatus.last_backup_at)}（
              {backupAgeLabel(backupStatus.last_backup_at)}）
            </p>
          )
        ))}

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          加载中…
        </div>
      ) : loadError ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-10 text-sm text-muted-foreground">
          <p className="text-destructive">{loadError}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void refreshAll()}
          >
            <RefreshCw className="size-4" />
            重试
          </Button>
        </div>
      ) : !hasTerms ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-12 text-center text-sm text-muted-foreground">
          <Search className="size-8 opacity-50" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">还没有搜索词</p>
            <p>
              手动新增一个词，或把一批词粘贴进来；以后点一下就能复制使用。
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button onClick={openCreate}>
              <Plus className="size-4" />
              手动新增
            </Button>
            <Button variant="outline" onClick={() => setPasteOpen(true)}>
              <ClipboardPaste className="size-4" />
              批量粘贴
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={searchRef}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索搜索词或备注…"
                  className="pl-8"
                  aria-label="搜索搜索词"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => {
                      setSearch("")
                      searchRef.current?.focus()
                    }}
                    className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                    aria-label="清空搜索"
                  >
                    <X className="size-4" />
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={sort}
                  onValueChange={(value) => setSort(value as SortKey)}
                >
                  <SelectTrigger
                    className="h-9 w-[152px]"
                    aria-label="排序方式"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="similar">按相似度</SelectItem>
                    <SelectItem value="name">按名称</SelectItem>
                    <SelectItem value="recent_used">按最近使用</SelectItem>
                  </SelectContent>
                </Select>
                <div
                  className="flex items-center rounded-md border p-0.5"
                  role="group"
                  aria-label="每行显示列数"
                >
                  {([3, 4, 5, 6] as const).map((count) => (
                    <button
                      key={count}
                      type="button"
                      onClick={() => changeColumns(count)}
                      title={`每行 ${count} 个`}
                      aria-pressed={columns === count}
                      className={cn(
                        "rounded px-1.5 py-1 text-xs font-medium transition-colors",
                        columns === count
                          ? "bg-primary text-primary-foreground"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {count}列
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="shrink-0 text-xs text-muted-foreground">
                点击打开链接（可选）
              </span>
              <Input
                value={urlTemplate}
                onChange={(event) => changeUrlTemplate(event.target.value)}
                placeholder="如 https://www.google.com/search?q={keyword}，{keyword} 会替换为搜索词；留空则点击复制"
                className="h-8 min-w-[240px] flex-1 font-mono text-xs"
                spellCheck={false}
                aria-label="点击卡片打开的搜索链接模板"
              />
              {urlTemplate && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-7 shrink-0 text-muted-foreground"
                  onClick={() => changeUrlTemplate("")}
                  title="清空模板（点击卡片恢复为复制）"
                  aria-label="清空链接模板"
                >
                  <X className="size-3.5" />
                </Button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <FilterPill
                active={sourceFilter === "all"}
                label={`全部 ${data?.summary.total ?? 0}`}
                onClick={() => setSourceFilter("all")}
              />
              {SOURCE_ORDER.map((kind) => {
                const count = data?.summary.by_source[kind] ?? 0
                return (
                  <FilterPill
                    key={kind}
                    active={sourceFilter === kind}
                    disabled={count === 0 && sourceFilter !== kind}
                    label={`${SOURCE_META[kind].label} ${count}`}
                    onClick={() => setSourceFilter(kind)}
                  />
                )
              })}
              <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
                <span
                  className="hidden items-center gap-1 sm:flex"
                  title="对数色阶：按使用次数取对数映射到单色深浅，次数越多底色越深"
                >
                  底色越深 = 使用越多
                  <span className="flex items-center gap-1" aria-hidden="true">
                    <span>少</span>
                    <span
                      className="h-2.5 w-24 rounded-full ring-1 ring-black/10"
                      style={{ background: CARD_HEAT_GRADIENT }}
                    />
                    <span>多</span>
                  </span>
                </span>
                <span>共 {filteredTerms.length} 个</span>
              </span>
            </div>
          </div>

          {filteredTerms.length === 0 ? (
            <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
              {search.trim()
                ? `没有匹配「${search.trim()}」的搜索词`
                : "当前来源下还没有搜索词"}
            </div>
          ) : (
            <div className={cn("grid gap-2", GRID_COLUMNS[columns])}>
              {filteredTerms.map((term) => (
                <TermRow
                  key={term.id}
                  term={term}
                  highlighted={highlightId === term.id}
                  maxUseCount={maxUseCount}
                  openMode={Boolean(urlTemplate.trim())}
                  onCopy={(item) => void handleOpenTerm(item)}
                  onEdit={openEdit}
                  onDelete={setDeleteTarget}
                />
              ))}
            </div>
          )}
        </>
      )}

      <TermFormDialog
        open={formOpen}
        term={editingTerm}
        onOpenChange={(open) => {
          setFormOpen(open)
          if (!open) setEditingTerm(null)
        }}
        onSaved={reload}
        onLocate={handleLocate}
      />

      <PasteDialog
        open={pasteOpen}
        onOpenChange={setPasteOpen}
        onImported={reload}
      />

      <Dialog
        open={resetOpen}
        onOpenChange={(open) => {
          if (!open && !resetting) setResetOpen(false)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>重置使用数据</DialogTitle>
            <DialogDescription>
              将清空所有搜索词的使用次数与最近使用时间（卡片热力底色全部恢复为白底），词条本身保留。此操作无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={resetting}
              onClick={() => setResetOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={resetting}
              onClick={() => void confirmResetUsage()}
            >
              {resetting ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <RotateCcw className="size-4" />
              )}
              重置使用数据
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>彻底删除搜索词</DialogTitle>
            <DialogDescription>
              将永久删除「{deleteTarget?.term}
              」及其来源记录、复制与使用记录，删除后无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={deleting}
              onClick={() => setDeleteTarget(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleting}
              onClick={() => void confirmDelete()}
            >
              {deleting ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Trash2 className="size-4" />
              )}
              彻底删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

// --- Dialogs ---------------------------------------------------------------

function TermFormDialog({
  open,
  term,
  onOpenChange,
  onSaved,
  onLocate,
}: {
  open: boolean
  term: SearchTerm | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void | Promise<void>
  onLocate: (existingId: string, termText: string) => void
}) {
  const [text, setText] = useState("")
  const [note, setNote] = useState("")
  const [saving, setSaving] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<{
    id: string
    archived: boolean
  } | null>(null)

  useEffect(() => {
    if (!open) return
    setText(term?.term ?? "")
    setNote(term?.note ?? "")
    setError(null)
    setConflict(null)
  }, [open, term])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const trimmed = text.trim()
    if (!trimmed) {
      setError("请输入搜索词")
      return
    }
    if (trimmed.length > MAX_TERM_LEN) {
      setError(`搜索词不能超过 ${MAX_TERM_LEN} 个字符`)
      return
    }
    setSaving(true)
    setError(null)
    setConflict(null)
    try {
      if (term) {
        await api.updateSearchTerm(term.id, { term: trimmed, note })
        toast.success("已保存修改")
      } else {
        const created = await api.createSearchTerm({ term: trimmed, note })
        toast.success("已新增搜索词", { description: created.term })
      }
      onOpenChange(false)
      await onSaved()
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.status === 409 &&
        err.detail &&
        typeof err.detail === "object"
      ) {
        const detail = err.detail as {
          message?: string
          existing_id?: string
          archived?: boolean
        }
        setError(detail.message ?? err.message)
        if (detail.existing_id) {
          setConflict({
            id: detail.existing_id,
            archived: Boolean(detail.archived),
          })
        }
      } else {
        setError(errorMessage(err, "保存失败"))
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleRestore() {
    if (!conflict || restoring) return
    setRestoring(true)
    try {
      await api.restoreSearchTerm(conflict.id)
      toast.success("已恢复已归档的搜索词")
      onOpenChange(false)
      await onSaved()
    } catch (err) {
      setError(errorMessage(err, "恢复失败"))
    } finally {
      setRestoring(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{term ? "编辑搜索词" : "手动新增搜索词"}</DialogTitle>
            <DialogDescription>
              {term
                ? "修改后来源与使用记录保持不变。"
                : "新增的词会标记来源为「手动输入」。"}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <label
              htmlFor="search-term-input"
              className="text-xs text-muted-foreground"
            >
              搜索词
            </label>
            <Input
              id="search-term-input"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder="例如：天气"
              autoFocus
              maxLength={MAX_TERM_LEN + 30}
            />
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>1~{MAX_TERM_LEN} 个字符</span>
              <span className="tabular-nums">
                {text.trim().length}/{MAX_TERM_LEN}
              </span>
            </div>
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="search-term-note"
              className="text-xs text-muted-foreground"
            >
              备注（可选）
            </label>
            <Textarea
              id="search-term-note"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="这个词是从哪看到的、指向什么…"
              rows={3}
            />
          </div>
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              <p>{error}</p>
              {conflict && (
                <div className="mt-2 flex gap-2">
                  {conflict.archived ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={restoring}
                      onClick={() => void handleRestore()}
                    >
                      {restoring ? (
                        <Loader2 className="size-3.5 animate-spin" />
                      ) : (
                        <RefreshCw className="size-3.5" />
                      )}
                      恢复该词条
                    </Button>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        onLocate(conflict.id, text.trim())
                        onOpenChange(false)
                      }}
                    >
                      在列表中定位
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" disabled={saving}>
              {saving ? (
                <Loader2 className="size-4 animate-spin" />
              ) : term ? (
                <Check className="size-4" />
              ) : (
                <Plus className="size-4" />
              )}
              {term ? "保存" : "新增"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function PasteDialog({
  open,
  onOpenChange,
  onImported,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onImported: () => void | Promise<void>
}) {
  const [text, setText] = useState("")
  const [batchNote, setBatchNote] = useState("")
  const [splitMode, setSplitMode] = useState<"line" | "line+delims">("line")
  const [preview, setPreview] = useState<PastePreviewResponse | null>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [previewing, setPreviewing] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setText("")
    setBatchNote("")
    setSplitMode("line")
    setPreview(null)
    setSelected(new Set())
    setError(null)
  }, [open])

  function changeText(value: string) {
    setText(value)
    setPreview(null)
    setSelected(new Set())
    setError(null)
  }

  function changeSplitMode(next: "line" | "line+delims") {
    setSplitMode(next)
    setPreview(null)
    setSelected(new Set())
    setError(null)
  }

  async function handlePreview() {
    if (!text.trim() || previewing) return
    setPreviewing(true)
    setError(null)
    try {
      const result = await api.previewSearchTermsPaste({
        text,
        split_mode: splitMode,
      })
      setPreview(result)
      setSelected(
        new Set(
          result.items
            .filter((item) => item.status === "new")
            .map((item) => item.norm_term),
        ),
      )
    } catch (err) {
      setError(errorMessage(err, "解析失败"))
    } finally {
      setPreviewing(false)
    }
  }

  function toggleItem(normTerm: string) {
    setSelected((previous) => {
      const next = new Set(previous)
      if (next.has(normTerm)) next.delete(normTerm)
      else next.add(normTerm)
      return next
    })
  }

  const selectableNorms = useMemo(
    () =>
      preview
        ? preview.items
            .filter((item) => item.status === "new")
            .map((item) => item.norm_term)
        : [],
    [preview],
  )

  function selectAll() {
    setSelected(new Set(selectableNorms))
  }

  function clearSelection() {
    setSelected(new Set())
  }

  async function handleCommit() {
    if (!preview || committing) return
    if (selected.size === 0) {
      setError("请至少勾选一个新搜索词")
      return
    }
    setCommitting(true)
    setError(null)
    try {
      const result = await api.commitSearchTermsPaste({
        text,
        split_mode: splitMode,
        batch_note: batchNote,
        selected: Array.from(selected),
      })
      const skippedText = result.skipped
        ? `，过滤 ${result.skipped} 条（已存在 / 重复 / 无效）`
        : ""
      toast.success(`已导入：新增 ${result.created} 个${skippedText}`)
      onOpenChange(false)
      await onImported()
    } catch (err) {
      setError(errorMessage(err, "导入失败"))
    } finally {
      setCommitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <div className="space-y-4">
          <DialogHeader>
            <DialogTitle>批量粘贴搜索词</DialogTitle>
            <DialogDescription>
              粘贴多行文本，每行一个搜索词；先解析预览，确认后写入词库。与已有词重复或本次粘贴内重复的都会被自动过滤，只导入新词。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <Textarea
              value={text}
              onChange={(event) => changeText(event.target.value)}
              placeholder={"每行一个搜索词，例如：\n天气\n风景名胜\n…"}
              rows={7}
              className="font-mono text-xs"
              autoFocus
            />
            <p className="text-[11px] text-muted-foreground">
              单次最多 2000 行 / 200 KB
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor="paste-batch-note"
                className="text-xs text-muted-foreground"
              >
                来源备注（可选）
              </label>
              <Input
                id="paste-batch-note"
                value={batchNote}
                onChange={(event) => setBatchNote(event.target.value)}
                placeholder="例如：某论坛帖子 / 群聊记录"
                maxLength={100}
              />
            </div>
            <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2">
              <div className="space-y-0.5">
                <p className="text-xs font-medium">同时按标点 / 空格拆分</p>
                <p className="text-[11px] text-muted-foreground">
                  逗号、顿号、分号、Tab、空格
                </p>
              </div>
              <Switch
                checked={splitMode === "line+delims"}
                onCheckedChange={(checked) =>
                  changeSplitMode(checked ? "line+delims" : "line")
                }
                aria-label="同时按标点或空格拆分"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="text-xs text-muted-foreground">
              {preview
                ? `共解析 ${preview.summary.lines} 条 · 有效 ${preview.summary.valid} 条`
                : "贴好后点击右侧按钮解析"}
            </div>
            <Button
              type="button"
              variant="secondary"
              disabled={!text.trim() || previewing}
              onClick={() => void handlePreview()}
            >
              {previewing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Search className="size-4" />
              )}
              解析预览
            </Button>
          </div>

          {preview && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="rounded bg-emerald-100 px-2 py-0.5 font-medium text-emerald-700">
                  新增 {preview.summary.new}
                </span>
                <span className="rounded bg-slate-100 px-2 py-0.5 font-medium text-slate-600">
                  已存在（过滤） {preview.summary.existing}
                </span>
                <span className="rounded bg-muted px-2 py-0.5 font-medium text-muted-foreground">
                  重复忽略 {preview.summary.duplicate}
                </span>
                <span className="rounded bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                  已归档 {preview.summary.archived}
                </span>
                <span className="rounded bg-red-100 px-2 py-0.5 font-medium text-red-700">
                  无效 {preview.summary.invalid}
                </span>
                <span className="ml-auto text-muted-foreground">
                  已勾选 {selected.size} 个
                </span>
              </div>
              {preview.items.length === 0 ? (
                <div className="rounded-md border border-dashed py-6 text-center text-xs text-muted-foreground">
                  没有解析到有效的搜索词
                </div>
              ) : (
                <>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={selectAll}
                    >
                      全选可选
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={clearSelection}
                    >
                      取消全选
                    </Button>
                  </div>
                  <div className="max-h-56 divide-y overflow-y-auto rounded-md border text-xs">
                    {preview.items.map((item, index) => {
                      const selectable = item.status === "new"
                      const checked =
                        selectable && selected.has(item.norm_term)
                      const meta = PASTE_STATUS_META[item.status]
                      return (
                        <label
                          key={`${item.line_no}-${index}`}
                          className={cn(
                            "flex items-center gap-2 px-2.5 py-1.5",
                            selectable
                              ? "cursor-pointer hover:bg-muted/50"
                              : "opacity-70",
                          )}
                        >
                          <input
                            type="checkbox"
                            className="size-3.5 accent-[#257de0]"
                            checked={checked}
                            disabled={!selectable}
                            onChange={() => toggleItem(item.norm_term)}
                          />
                          <span className="w-7 shrink-0 text-right font-mono text-[10px] text-muted-foreground">
                            {item.line_no}
                          </span>
                          <span
                            className={cn(
                              "min-w-0 flex-1 break-all",
                              item.status === "duplicate" && "line-through",
                            )}
                          >
                            {item.term || "（空）"}
                          </span>
                          <span
                            className={cn(
                              "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium whitespace-nowrap",
                              meta.className,
                            )}
                          >
                            {meta.label}
                          </span>
                          {item.reason && (
                            <span
                              className="hidden max-w-40 truncate text-[11px] text-muted-foreground sm:inline"
                              title={item.reason}
                            >
                              {item.reason}
                            </span>
                          )}
                        </label>
                      )
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {error && (
            <p className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={committing}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              disabled={!preview || selected.size === 0 || committing}
              onClick={() => void handleCommit()}
            >
              {committing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Check className="size-4" />
              )}
              确认导入{preview ? `（${selected.size}）` : ""}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
