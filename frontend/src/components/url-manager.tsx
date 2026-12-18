import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from "react"
import {
  Camera,
  Check,
  Copy,
  Download,
  Globe,
  ImagePlus,
  Loader2,
  Pencil,
  Pin,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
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
import { api, type BookmarkPayload } from "@/lib/api"
import { cn } from "@/lib/utils"
import type {
  Bookmark,
  BookmarkCategory,
  BookmarkListResponse,
  ImportBookmarksResult,
} from "@/types"

type Filter = "all" | "uncategorized" | number
type ColumnCount = 2 | 3 | 4
const PREVIEW_MAX_WIDTH = 640
const HOVER_DELAY_MS = 300
const PREVIEW_POPUP_WIDTH = 288
const COLUMN_STORAGE_KEY = "url-manager-columns"
const GRID_COLUMNS: Record<ColumnCount, string> = {
  2: "sm:grid-cols-2",
  3: "sm:grid-cols-2 lg:grid-cols-3",
  4: "sm:grid-cols-2 lg:grid-cols-4",
}

function readColumnCount(): ColumnCount {
  try {
    const raw = window.localStorage.getItem(COLUMN_STORAGE_KEY)
    if (raw === "2" || raw === "3" || raw === "4") {
      return Number(raw) as ColumnCount
    }
  } catch {
    // ignore storage errors
  }
  return 4
}

function GridFillers({ count, columns }: { count: number; columns: ColumnCount }) {
  if (columns === 2) {
    return count % 2 === 1 ? (
      <div className="hidden bg-card sm:block" aria-hidden="true" />
    ) : null
  }
  const twoColGap = count % 2 === 1 ? 1 : 0
  const wideGap = (columns - (count % columns)) % columns
  return (
    <>
      {twoColGap > 0 && (
        <div className="hidden bg-card sm:block lg:hidden" aria-hidden="true" />
      )}
      {Array.from({ length: wideGap }, (_, index) => (
        <div key={index} className="hidden bg-card lg:block" aria-hidden="true" />
      ))}
    </>
  )
}

function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "")
  } catch {
    return url
  }
}

function normalizeKey(raw: string): string {
  let text = raw.trim()
  if (!text) return ""
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    text = `https://${text}`
  }
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return ""
    let path = parsed.pathname || "/"
    while (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1)
    const pathPart = path === "/" ? "" : path
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathPart}${parsed.search}`
  } catch {
    return ""
  }
}

function tileHue(text: string): number {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) >>> 0
  }
  return hash % 360
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function faviconSrc(bookmark: Bookmark): string {
  const base = `/api/bookmarks/favicon?url=${encodeURIComponent(bookmark.url)}`
  return bookmark.icon_url
    ? `${base}&icon=${encodeURIComponent(bookmark.icon_url)}`
    : base
}

function Favicon({
  bookmark,
  compact = false,
}: {
  bookmark: Bookmark
  compact?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const label = (bookmark.title || domainOf(bookmark.url) || "?").trim()
  const letter = (label[0] ?? "?").toUpperCase()
  if (failed) {
    return (
      <span
        className={cn(
          "flex shrink-0 items-center justify-center rounded-md font-semibold text-white",
          compact ? "size-6 text-xs" : "size-8 text-sm",
        )}
        style={{ backgroundColor: `hsl(${tileHue(domainOf(bookmark.url))} 55% 45%)` }}
        aria-hidden="true"
      >
        {letter}
      </span>
    )
  }
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden rounded-md border bg-background",
        compact ? "size-6" : "size-8",
      )}
    >
      <img
        src={faviconSrc(bookmark)}
        alt=""
        loading="lazy"
        className={cn("object-contain", compact ? "size-4" : "size-5")}
        onError={() => setFailed(true)}
      />
    </span>
  )
}

async function preparePreview(blob: Blob): Promise<Blob> {
  if (blob.type === "image/gif") return blob
  try {
    const bitmap = await createImageBitmap(blob)
    const scale = Math.min(1, PREVIEW_MAX_WIDTH / bitmap.width)
    if (scale === 1 && blob.size <= 400 * 1024) {
      bitmap.close()
      return blob
    }
    const width = Math.max(1, Math.round(bitmap.width * scale))
    const height = Math.max(1, Math.round(bitmap.height * scale))
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext("2d")
    if (!context) {
      bitmap.close()
      return blob
    }
    context.drawImage(bitmap, 0, 0, width, height)
    bitmap.close()
    const compressed = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/webp", 0.82),
    )
    if (compressed && compressed.size > 0 && compressed.size < blob.size) {
      return compressed
    }
    return blob
  } catch {
    return blob
  }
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

export function UrlManagerPage({ active }: { active?: boolean }) {
  const [data, setData] = useState<BookmarkListResponse>({
    categories: [],
    bookmarks: [],
  })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<Filter>("all")
  const [columns, setColumns] = useState<ColumnCount>(readColumnCount)

  function changeColumns(next: ColumnCount) {
    setColumns(next)
    try {
      window.localStorage.setItem(COLUMN_STORAGE_KEY, String(next))
    } catch {
      // ignore storage errors
    }
  }

  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<Bookmark | null>(null)
  const [categoryDialogOpen, setCategoryDialogOpen] = useState(false)

  const [importCandidate, setImportCandidate] = useState<{
    fileName: string
    data: unknown
    count: number
  } | null>(null)
  const [importing, setImporting] = useState(false)

  const [hoverPreview, setHoverPreview] = useState<{
    url: string
    top: number
    left: number
  } | null>(null)

  const searchRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const hoverTimerRef = useRef<number | null>(null)

  const refresh = useCallback(async () => {
    try {
      const next = await api.listBookmarks()
      setData(next)
      setLoadError(null)
    } catch (error) {
      setLoadError(errorMessage(error, "加载网址列表失败"))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (active) {
      searchRef.current?.focus()
    }
  }, [active])

  const clearHover = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
    setHoverPreview(null)
  }, [])

  useEffect(() => {
    window.addEventListener("scroll", clearHover, true)
    return () => {
      window.removeEventListener("scroll", clearHover, true)
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current)
      }
    }
  }, [clearHover])

  const scheduleHover = useCallback(
    (bookmark: Bookmark, element: HTMLElement) => {
      if (!bookmark.preview_url) return
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current)
      }
      hoverTimerRef.current = window.setTimeout(() => {
        const rect = element.getBoundingClientRect()
        const left =
          rect.right + 12 + PREVIEW_POPUP_WIDTH <= window.innerWidth
            ? rect.right + 12
            : Math.max(8, rect.left - PREVIEW_POPUP_WIDTH - 12)
        const top = Math.min(
          Math.max(8, rect.top),
          Math.max(8, window.innerHeight - 230),
        )
        setHoverPreview({ url: bookmark.preview_url!, top, left })
      }, HOVER_DELAY_MS)
    },
    [],
  )

  const query = search.trim().toLowerCase()
  const filtered = useMemo(() => {
    return data.bookmarks.filter((bookmark) => {
      if (filter === "uncategorized") {
        if (bookmark.category_id !== null) return false
      } else if (typeof filter === "number") {
        if (bookmark.category_id !== filter) return false
      }
      if (!query) return true
      const haystack = [
        bookmark.title,
        bookmark.url,
        bookmark.notes,
        bookmark.category_name ?? "",
      ]
        .join("\n")
        .toLowerCase()
      return haystack.includes(query)
    })
  }, [data.bookmarks, filter, query])

  const pinnedItems = useMemo(
    () => filtered.filter((bookmark) => bookmark.pinned),
    [filtered],
  )
  const categoryGroups = useMemo(() => {
    const otherItems = filtered.filter((bookmark) => !bookmark.pinned)
    if (otherItems.length === 0) return []
    const knownIds = new Set(data.categories.map((category) => category.id))
    const groups: { key: string; label: string; items: Bookmark[] }[] = []
    for (const category of data.categories) {
      const items = otherItems.filter(
        (bookmark) => bookmark.category_id === category.id,
      )
      if (items.length > 0) {
        groups.push({
          key: `cat-${category.id}`,
          label: category.name,
          items,
        })
      }
    }
    const uncategorized = otherItems.filter(
      (bookmark) =>
        bookmark.category_id === null || !knownIds.has(bookmark.category_id),
    )
    if (uncategorized.length > 0) {
      groups.push({ key: "uncategorized", label: "未分类", items: uncategorized })
    }
    return groups
  }, [filtered, data.categories])

  const categoryCounts = useMemo(() => {
    const counts = new Map<number, number>()
    let uncategorized = 0
    for (const bookmark of data.bookmarks) {
      if (bookmark.category_id === null) {
        uncategorized += 1
      } else {
        counts.set(
          bookmark.category_id,
          (counts.get(bookmark.category_id) ?? 0) + 1,
        )
      }
    }
    return { counts, uncategorized }
  }, [data.bookmarks])

  function openCreate() {
    clearHover()
    setEditing(null)
    setFormOpen(true)
  }

  function openEdit(bookmark: Bookmark) {
    clearHover()
    setEditing(bookmark)
    setFormOpen(true)
  }

  async function handleTogglePin(bookmark: Bookmark) {
    try {
      const updated = await api.updateBookmark(bookmark.id, {
        url: bookmark.url,
        title: bookmark.title,
        notes: bookmark.notes,
        category_id: bookmark.category_id,
        pinned: !bookmark.pinned,
        icon_url: bookmark.icon_url,
      })
      setData((previous) => ({
        ...previous,
        bookmarks: previous.bookmarks.map((item) =>
          item.id === updated.id ? updated : item,
        ),
      }))
      toast.success(updated.pinned ? "已置顶" : "已取消置顶")
    } catch (error) {
      toast.error(errorMessage(error, "操作失败"))
    }
  }

  async function handleDelete(bookmark: Bookmark) {
    const name = bookmark.title || domainOf(bookmark.url)
    if (!window.confirm(`确定删除「${name}」吗？`)) return
    try {
      await api.deleteBookmark(bookmark.id)
      setData((previous) => ({
        ...previous,
        bookmarks: previous.bookmarks.filter((item) => item.id !== bookmark.id),
      }))
      toast.success("已删除")
    } catch (error) {
      toast.error(errorMessage(error, "删除失败"))
    }
  }

  async function handleCopy(bookmark: Bookmark) {
    const ok = await copyToClipboard(bookmark.url)
    if (ok) {
      toast.success("已复制链接", { description: bookmark.url })
    } else {
      toast.error("复制失败，请手动复制")
    }
  }

  function handleExport() {
    const link = document.createElement("a")
    link.href = api.exportBookmarksUrl()
    link.rel = "noopener"
    document.body.appendChild(link)
    link.click()
    link.remove()
    toast.success("已开始下载 JSON 备份")
  }

  async function handleImportFile(file: File | undefined | null) {
    if (!file) return
    try {
      const text = await file.text()
      const parsed: unknown = JSON.parse(text)
      let count = 0
      if (Array.isArray(parsed)) {
        count = parsed.length
      } else if (
        parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { bookmarks?: unknown }).bookmarks)
      ) {
        count = (parsed as { bookmarks: unknown[] }).bookmarks.length
      } else {
        toast.error("备份文件格式不正确：缺少 bookmarks 列表")
        return
      }
      setImportCandidate({ fileName: file.name, data: parsed, count })
    } catch {
      toast.error("无法解析 JSON 文件")
    } finally {
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  async function handleImport(mode: "merge" | "replace") {
    if (!importCandidate || importing) return
    if (
      mode === "replace" &&
      !window.confirm("覆盖导入会清空当前全部网址和分类（包括预览图），确定继续吗？")
    ) {
      return
    }
    setImporting(true)
    try {
      const result: ImportBookmarksResult = await api.importBookmarks(
        importCandidate.data,
        mode,
      )
      const skippedText = result.skipped
        ? `，跳过 ${result.skipped} 条（重复或无效）`
        : ""
      toast.success(`导入完成：新增 ${result.added} 条${skippedText}`, {
        description: result.categories_created
          ? `新建 ${result.categories_created} 个分类`
          : undefined,
      })
      setImportCandidate(null)
      setFilter("all")
      await refresh()
    } catch (error) {
      toast.error(errorMessage(error, "导入失败"))
    } finally {
      setImporting(false)
    }
  }

  const handleCreateCategory = useCallback(
    async (name: string): Promise<BookmarkCategory | null> => {
      try {
        const created = await api.createBookmarkCategory(name)
        setData((previous) => ({
          ...previous,
          categories: [...previous.categories, created],
        }))
        return created
      } catch (error) {
        toast.error(errorMessage(error, "创建分类失败"))
        return null
      }
    },
    [],
  )

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref={searchRef}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索标题、网址、备注、分类…"
              className="pl-8"
              aria-label="搜索网址"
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
            <Button onClick={openCreate}>
              <Plus className="size-4" />
              新增网址
            </Button>
            <Button variant="outline" onClick={handleExport}>
              <Download className="size-4" />
              导出 JSON
            </Button>
            <Button
              variant="outline"
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload className="size-4" />
              导入
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(event) =>
                void handleImportFile(event.target.files?.[0])
              }
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <FilterPill
            active={filter === "all"}
            label={`全部 ${data.bookmarks.length}`}
            onClick={() => setFilter("all")}
          />
          {data.categories.map((category) => (
            <FilterPill
              key={category.id}
              active={filter === category.id}
              label={`${category.name} ${categoryCounts.counts.get(category.id) ?? 0}`}
              onClick={() => setFilter(category.id)}
            />
          ))}
          {(categoryCounts.uncategorized > 0 || filter === "uncategorized") && (
            <FilterPill
              active={filter === "uncategorized"}
              label={`未分类 ${categoryCounts.uncategorized}`}
              onClick={() => setFilter("uncategorized")}
            />
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <div
              className="flex items-center rounded-md border p-0.5"
              role="group"
              aria-label="每行显示列数"
            >
              {([2, 3, 4] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  onClick={() => changeColumns(count)}
                  title={`每行 ${count} 个网址`}
                  aria-pressed={columns === count}
                  className={cn(
                    "rounded px-2 py-0.5 text-xs font-medium transition-colors",
                    columns === count
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {count}列
                </button>
              ))}
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 text-muted-foreground"
              onClick={() => setCategoryDialogOpen(true)}
            >
              <Settings2 className="size-3.5" />
              管理分类
            </Button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-12 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          加载中…
        </div>
      ) : loadError ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-10 text-sm text-muted-foreground">
          <p className="text-destructive">{loadError}</p>
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            <RefreshCw className="size-4" />
            重试
          </Button>
        </div>
      ) : data.bookmarks.length === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-12 text-center text-sm text-muted-foreground">
          <Globe className="size-8 opacity-50" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">还没有收录网址</p>
            <p>点击「新增网址」添加常用网站，数据保存在本机 data/bookmarks.db。</p>
          </div>
          <Button onClick={openCreate}>
            <Plus className="size-4" />
            新增第一个网址
          </Button>
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
          {query
            ? `没有匹配「${search.trim()}」的网址`
            : "当前分类下还没有网址"}
        </div>
      ) : (
        <div
          className={cn(
            "grid grid-cols-1 gap-px overflow-hidden rounded-lg border bg-border",
            GRID_COLUMNS[columns],
          )}
        >
          {pinnedItems.length > 0 && (
            <Fragment>
              <h3 className="col-span-full flex items-center gap-1.5 bg-muted px-2.5 py-1.5 text-xs font-semibold">
                <Pin className="size-3 fill-current text-amber-500" />
                置顶
                <span className="font-normal text-muted-foreground">
                  {pinnedItems.length}
                </span>
              </h3>
              {pinnedItems.map((bookmark) => (
                <BookmarkRow
                  key={bookmark.id}
                  bookmark={bookmark}
                  showCategory
                  showDomain={columns === 2}
                  onHoverStart={scheduleHover}
                  onHoverEnd={clearHover}
                  onTogglePin={(item) => void handleTogglePin(item)}
                  onCopy={(item) => void handleCopy(item)}
                  onEdit={openEdit}
                  onDelete={(item) => void handleDelete(item)}
                />
              ))}
              <GridFillers count={pinnedItems.length} columns={columns} />
            </Fragment>
          )}

          {categoryGroups.map((group) => (
            <Fragment key={group.key}>
              <h3 className="col-span-full flex items-center gap-1.5 bg-muted px-2.5 py-1.5 text-xs font-semibold">
                {group.label}
                <span className="font-normal text-muted-foreground">
                  {group.items.length}
                </span>
              </h3>
              {group.items.map((bookmark) => (
                <BookmarkRow
                  key={bookmark.id}
                  bookmark={bookmark}
                  showDomain={columns === 2}
                  onHoverStart={scheduleHover}
                  onHoverEnd={clearHover}
                  onTogglePin={(item) => void handleTogglePin(item)}
                  onCopy={(item) => void handleCopy(item)}
                  onEdit={openEdit}
                  onDelete={(item) => void handleDelete(item)}
                />
              ))}
              <GridFillers count={group.items.length} columns={columns} />
            </Fragment>
          ))}
        </div>
      )}

      {hoverPreview && (
        <div
          className="pointer-events-none fixed z-40 w-72 overflow-hidden rounded-lg border bg-background p-1 shadow-xl"
          style={{ top: hoverPreview.top, left: hoverPreview.left }}
        >
          <img
            src={hoverPreview.url}
            alt=""
            className="max-h-48 w-full rounded bg-muted object-contain"
          />
        </div>
      )}

      <BookmarkFormDialog
        open={formOpen}
        bookmark={editing}
        categories={data.categories}
        allBookmarks={data.bookmarks}
        defaultCategoryId={typeof filter === "number" ? filter : null}
        onOpenChange={(open) => {
          setFormOpen(open)
          if (!open) clearHover()
        }}
        onSaved={() => void refresh()}
        onCreateCategory={handleCreateCategory}
        onEditExisting={(bookmark) => setEditing(bookmark)}
      />

      <CategoryManagerDialog
        open={categoryDialogOpen}
        categories={data.categories}
        counts={categoryCounts.counts}
        uncategorized={categoryCounts.uncategorized}
        onOpenChange={setCategoryDialogOpen}
        onChanged={async () => {
          await refresh()
        }}
      />

      <ImportDialog
        candidate={importCandidate}
        importing={importing}
        onOpenChange={(open) => {
          if (!open && !importing) setImportCandidate(null)
        }}
        onConfirm={(mode) => void handleImport(mode)}
      />
    </div>
  )
}

function FilterPill({
  active,
  label,
  onClick,
}: {
  active: boolean
  label: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
        active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-background text-muted-foreground hover:text-foreground",
      )}
    >
      {label}
    </button>
  )
}

function BookmarkRow({
  bookmark,
  showCategory = false,
  showDomain = false,
  onHoverStart,
  onHoverEnd,
  onTogglePin,
  onCopy,
  onEdit,
  onDelete,
}: {
  bookmark: Bookmark
  showCategory?: boolean
  showDomain?: boolean
  onHoverStart: (bookmark: Bookmark, element: HTMLElement) => void
  onHoverEnd: () => void
  onTogglePin: (bookmark: Bookmark) => void
  onCopy: (bookmark: Bookmark) => void
  onEdit: (bookmark: Bookmark) => void
  onDelete: (bookmark: Bookmark) => void
}) {
  const title = bookmark.title || domainOf(bookmark.url)
  return (
    <div
      className="group relative flex min-w-0 items-center gap-2 bg-card px-2.5 py-1.5"
      onMouseEnter={(event) => onHoverStart(bookmark, event.currentTarget)}
      onMouseLeave={onHoverEnd}
    >
      <Favicon
        key={bookmark.icon_url ?? bookmark.url}
        bookmark={bookmark}
        compact
      />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <a
            href={bookmark.url}
            target="_blank"
            rel="noreferrer noopener"
            title={bookmark.url}
            className="truncate text-sm font-medium hover:underline"
          >
            {title}
          </a>
          {showCategory && bookmark.category_name && (
            <Badge
              variant="secondary"
              className="shrink-0 text-[11px] font-normal"
            >
              {bookmark.category_name}
            </Badge>
          )}
          {bookmark.has_preview && (
            <Camera
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-label="悬停查看预览图"
            />
          )}
          {showDomain && (
            <span
              className="ml-auto hidden shrink-0 text-xs text-muted-foreground lg:inline"
              title={bookmark.url}
            >
              {domainOf(bookmark.url)}
            </span>
          )}
        </div>
        {bookmark.notes && (
          <p
            className="truncate text-xs text-muted-foreground"
            title={bookmark.notes}
          >
            {bookmark.notes.replace(/\s+/g, " ")}
          </p>
        )}
      </div>
      <div className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-0.5 bg-[linear-gradient(to_left,var(--color-card)_0%,var(--color-card)_55%,transparent_100%)] pr-1.5 pl-10 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100 max-sm:pointer-events-auto max-sm:opacity-100">
        <Button
          size="icon"
          variant="ghost"
          className={cn(
            "size-7",
            bookmark.pinned
              ? "text-amber-500 hover:text-amber-600"
              : "text-muted-foreground",
          )}
          title={bookmark.pinned ? "取消置顶" : "置顶"}
          aria-label={bookmark.pinned ? "取消置顶" : "置顶"}
          onClick={() => onTogglePin(bookmark)}
        >
          <Pin className={cn("size-3.5", bookmark.pinned && "fill-current")} />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground"
          title="复制链接"
          aria-label="复制链接"
          onClick={() => onCopy(bookmark)}
        >
          <Copy className="size-3.5" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground"
          title="编辑"
          aria-label="编辑"
          onClick={() => onEdit(bookmark)}
        >
          <Pencil className="size-3.5" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground hover:text-destructive"
          title="删除"
          aria-label="删除"
          onClick={() => onDelete(bookmark)}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}

function BookmarkFormDialog({
  open,
  bookmark,
  categories,
  allBookmarks,
  defaultCategoryId,
  onOpenChange,
  onSaved,
  onCreateCategory,
  onEditExisting,
}: {
  open: boolean
  bookmark: Bookmark | null
  categories: BookmarkCategory[]
  allBookmarks: Bookmark[]
  defaultCategoryId: number | null
  onOpenChange: (open: boolean) => void
  onSaved: () => void
  onCreateCategory: (name: string) => Promise<BookmarkCategory | null>
  onEditExisting: (bookmark: Bookmark) => void
}) {
  const [url, setUrl] = useState("")
  const [title, setTitle] = useState("")
  const [notes, setNotes] = useState("")
  const [categoryId, setCategoryId] = useState("none")
  const [pinned, setPinned] = useState(false)
  const [iconUrl, setIconUrl] = useState<string | null>(null)
  const [existingPreviewUrl, setExistingPreviewUrl] = useState<string | null>(null)
  const [removeExistingPreview, setRemoveExistingPreview] = useState(false)
  const [pendingPreview, setPendingPreview] = useState<Blob | null>(null)
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null)
  const [fetchingTitle, setFetchingTitle] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [newCategoryOpen, setNewCategoryOpen] = useState(false)
  const [newCategoryName, setNewCategoryName] = useState("")
  const [creatingCategory, setCreatingCategory] = useState(false)

  const fetchingRef = useRef(false)
  const previewInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setUrl(bookmark?.url ?? "")
    setTitle(bookmark?.title ?? "")
    setNotes(bookmark?.notes ?? "")
    setCategoryId(
      bookmark?.category_id != null
        ? String(bookmark.category_id)
        : defaultCategoryId != null
          ? String(defaultCategoryId)
          : "none",
    )
    setPinned(bookmark?.pinned ?? false)
    setIconUrl(bookmark?.icon_url ?? null)
    setExistingPreviewUrl(bookmark?.preview_url ?? null)
    setRemoveExistingPreview(false)
    setPendingPreview(null)
    setFetchingTitle(false)
    setSaving(false)
    setError(null)
    setNewCategoryOpen(false)
    setNewCategoryName("")
    fetchingRef.current = false
  }, [open, bookmark, defaultCategoryId])

  useEffect(() => {
    if (!pendingPreview) {
      setPendingPreviewUrl(null)
      return
    }
    const objectUrl = URL.createObjectURL(pendingPreview)
    setPendingPreviewUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [pendingPreview])

  const duplicate = useMemo(() => {
    const key = normalizeKey(url)
    if (!key) return null
    return (
      allBookmarks.find(
        (item) =>
          item.id !== bookmark?.id && normalizeKey(item.url) === key,
      ) ?? null
    )
  }, [url, allBookmarks, bookmark])

  const shownPreviewUrl =
    pendingPreviewUrl ??
    (removeExistingPreview ? null : existingPreviewUrl)

  const categoryValue =
    categoryId !== "none" && categories.some((c) => String(c.id) === categoryId)
      ? categoryId
      : "none"

  async function fetchTitleFor(rawUrl: string) {
    const trimmed = rawUrl.trim()
    if (!trimmed || fetchingRef.current) return
    fetchingRef.current = true
    setFetchingTitle(true)
    try {
      const result = await api.fetchBookmarkTitle(trimmed)
      if (result.title) setTitle(result.title)
      if (result.icon_url) setIconUrl(result.icon_url)
      if (!result.title) {
        toast.info("没有抓取到网页标题，请手动填写")
      }
    } catch (fetchError) {
      toast.error(errorMessage(fetchError, "抓取标题失败"))
    } finally {
      fetchingRef.current = false
      setFetchingTitle(false)
    }
  }

  function acceptImageFile(file: Blob | null | undefined) {
    if (!file) return
    if (!file.type.startsWith("image/")) {
      toast.error("请选择图片文件")
      return
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error("图片过大（上限 10 MB）")
      return
    }
    setPendingPreview(file)
    setRemoveExistingPreview(false)
  }

  function handlePaste(event: ClipboardEvent<HTMLFormElement>) {
    const items = event.clipboardData?.items
    if (!items) return
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const file = item.getAsFile()
        if (file) {
          event.preventDefault()
          acceptImageFile(file)
          return
        }
      }
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    const file = event.dataTransfer?.files?.[0]
    if (file) acceptImageFile(file)
  }

  function clearPreview() {
    setPendingPreview(null)
    if (bookmark?.has_preview) setRemoveExistingPreview(true)
  }

  async function handleAddCategory() {
    const name = newCategoryName.trim()
    if (!name || creatingCategory) return
    setCreatingCategory(true)
    try {
      const created = await onCreateCategory(name)
      if (created) {
        setCategoryId(String(created.id))
        setNewCategoryName("")
        setNewCategoryOpen(false)
      }
    } finally {
      setCreatingCategory(false)
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    if (!url.trim()) {
      setError("请填写网址")
      return
    }
    if (duplicate) {
      setError(
        `该网址已存在（在${duplicate.category_name ? `「${duplicate.category_name}」` : "未分类"}分类下）`,
      )
      return
    }
    setSaving(true)
    setError(null)
    const payload: BookmarkPayload = {
      url: url.trim(),
      title: title.trim(),
      notes,
      category_id: categoryId === "none" ? null : Number(categoryId),
      pinned,
      icon_url: iconUrl,
    }
    let saved: Bookmark | null = null
    try {
      saved = bookmark
        ? await api.updateBookmark(bookmark.id, payload)
        : await api.createBookmark(payload)
    } catch (submitError) {
      setError(errorMessage(submitError, "保存失败"))
      setSaving(false)
      return
    }

    if (saved) {
      try {
        if (pendingPreview) {
          const prepared = await preparePreview(pendingPreview)
          saved = await api.uploadBookmarkPreview(saved.id, prepared)
        } else if (removeExistingPreview && bookmark?.has_preview) {
          saved = await api.deleteBookmarkPreview(saved.id)
        }
      } catch (previewError) {
        toast.error("网址已保存，但预览图处理失败", {
          description: errorMessage(previewError, "请重试"),
        })
      }
      toast.success(bookmark ? "已保存修改" : "已添加网址")
      onSaved()
      onOpenChange(false)
    }
    setSaving(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
        <form onSubmit={handleSubmit} onPaste={handlePaste} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{bookmark ? "编辑网址" : "新增网址"}</DialogTitle>
            <DialogDescription>
              备注支持多行；可粘贴截图作为悬停预览图。
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="bookmark-url">
              网址 *
            </label>
            <Input
              id="bookmark-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              onBlur={() => {
                if (!title.trim() && url.trim()) void fetchTitleFor(url)
              }}
              placeholder="https://example.com"
              maxLength={4096}
              autoFocus
            />
            {duplicate && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-amber-600">
                <span>
                  该网址已存在（在
                  {duplicate.category_name
                    ? `「${duplicate.category_name}」`
                    : "未分类"}
                  分类下）
                </span>
                <button
                  type="button"
                  className="underline underline-offset-2 hover:text-amber-700"
                  onClick={() => onEditExisting(duplicate)}
                >
                  改为编辑它
                </button>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="bookmark-title">
              标题
            </label>
            <div className="flex gap-2">
              <Input
                id="bookmark-title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="留空则显示域名；粘贴网址后会尝试自动抓取"
                maxLength={300}
              />
              <Button
                type="button"
                variant="outline"
                disabled={!url.trim() || fetchingTitle}
                onClick={() => void fetchTitleFor(url)}
                title="从网页抓取 <title>"
              >
                {fetchingTitle ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Globe className="size-4" />
                )}
                抓取标题
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium">分类</label>
            <div className="flex gap-2">
              <Select value={categoryValue} onValueChange={setCategoryId}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="未分类" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">未分类</SelectItem>
                  {categories.map((category) => (
                    <SelectItem key={category.id} value={String(category.id)}>
                      {category.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                type="button"
                variant="outline"
                onClick={() => setNewCategoryOpen((value) => !value)}
              >
                <Plus className="size-4" />
                新建分类
              </Button>
            </div>
            {newCategoryOpen && (
              <div className="flex gap-2 pt-1">
                <Input
                  value={newCategoryName}
                  onChange={(event) => setNewCategoryName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void handleAddCategory()
                    }
                  }}
                  placeholder="分类名称，如：设计工具"
                  maxLength={30}
                  autoFocus
                />
                <Button
                  type="button"
                  disabled={!newCategoryName.trim() || creatingCategory}
                  onClick={() => void handleAddCategory()}
                >
                  {creatingCategory ? (
                    <Loader2 className="size-4 animate-spin" />
                  ) : (
                    <Check className="size-4" />
                  )}
                  添加
                </Button>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <label className="text-xs font-medium" htmlFor="bookmark-notes">
              备注
            </label>
            <Textarea
              id="bookmark-notes"
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder={"如：需开代理\n用 XX 邮箱登录\n每周五更新"}
              rows={3}
              maxLength={5000}
            />
          </div>

          <div className="flex items-center justify-between rounded-md border px-3 py-2">
            <div>
              <p className="text-sm font-medium">置顶</p>
              <p className="text-xs text-muted-foreground">
                置顶网址固定显示在列表最上方
              </p>
            </div>
            <Switch
              checked={pinned}
              onCheckedChange={setPinned}
              aria-label="置顶"
            />
          </div>

          <div className="space-y-1.5">
            <p className="text-xs font-medium">预览图（可选）</p>
            <div
              onDragOver={(event) => event.preventDefault()}
              onDrop={handleDrop}
              className="flex min-h-24 items-center justify-center rounded-md border border-dashed p-2 text-center"
            >
              {shownPreviewUrl ? (
                <div className="space-y-2">
                  <img
                    src={shownPreviewUrl}
                    alt="预览图"
                    className="mx-auto max-h-40 rounded object-contain"
                  />
                  <div className="flex justify-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => previewInputRef.current?.click()}
                    >
                      <ImagePlus className="size-3.5" />
                      更换
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={clearPreview}
                    >
                      <Trash2 className="size-3.5" />
                      移除
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="space-y-2 py-2">
                  <p className="text-xs text-muted-foreground">
                    点击选择、拖拽图片到这里，或直接 Ctrl+V 粘贴截图
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => previewInputRef.current?.click()}
                  >
                    <ImagePlus className="size-3.5" />
                    选择图片
                  </Button>
                </div>
              )}
              <input
                ref={previewInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                className="hidden"
                onChange={(event) => {
                  acceptImageFile(event.target.files?.[0])
                  if (previewInputRef.current) previewInputRef.current.value = ""
                }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              鼠标悬停在网址卡片上时显示；图片保存在本机 data/previews。
            </p>
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button type="submit" disabled={saving || !url.trim()}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              {bookmark ? "保存修改" : "添加网址"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function CategoryManagerDialog({
  open,
  categories,
  counts,
  uncategorized,
  onOpenChange,
  onChanged,
}: {
  open: boolean
  categories: BookmarkCategory[]
  counts: Map<number, number>
  uncategorized: number
  onOpenChange: (open: boolean) => void
  onChanged: () => Promise<void>
}) {
  const [newName, setNewName] = useState("")
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editingName, setEditingName] = useState("")
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (open) {
      setNewName("")
      setEditingId(null)
      setEditingName("")
      setBusy(false)
    }
  }, [open])

  async function handleCreate() {
    const name = newName.trim()
    if (!name || busy) return
    setBusy(true)
    try {
      await api.createBookmarkCategory(name)
      setNewName("")
      await onChanged()
    } catch (error) {
      toast.error(errorMessage(error, "创建分类失败"))
    } finally {
      setBusy(false)
    }
  }

  async function handleRename(id: number) {
    const name = editingName.trim()
    if (!name || busy) return
    setBusy(true)
    try {
      await api.renameBookmarkCategory(id, name)
      setEditingId(null)
      setEditingName("")
      await onChanged()
    } catch (error) {
      toast.error(errorMessage(error, "重命名失败"))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete(category: BookmarkCategory) {
    const count = counts.get(category.id) ?? 0
    const extra = count
      ? `，其中 ${count} 条网址会变为「未分类」`
      : ""
    if (!window.confirm(`删除分类「${category.name}」${extra}？`)) return
    setBusy(true)
    try {
      await api.deleteBookmarkCategory(category.id)
      await onChanged()
    } catch (error) {
      toast.error(errorMessage(error, "删除分类失败"))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>管理分类</DialogTitle>
          <DialogDescription>
            一级分类即可，建议保持 5~8 个。删除分类不会删除其中的网址。
          </DialogDescription>
        </DialogHeader>

        <div className="flex gap-2">
          <Input
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                void handleCreate()
              }
            }}
            placeholder="新分类名称"
            maxLength={30}
          />
          <Button
            type="button"
            disabled={!newName.trim() || busy}
            onClick={() => void handleCreate()}
          >
            <Plus className="size-4" />
            添加
          </Button>
        </div>

        <div className="space-y-1">
          {categories.map((category) => (
            <div
              key={category.id}
              className="flex items-center gap-2 rounded-md border px-2.5 py-1.5"
            >
              {editingId === category.id ? (
                <>
                  <Input
                    value={editingName}
                    onChange={(event) => setEditingName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault()
                        void handleRename(category.id)
                      }
                      if (event.key === "Escape") setEditingId(null)
                    }}
                    maxLength={30}
                    className="h-8"
                    autoFocus
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!editingName.trim() || busy}
                    onClick={() => void handleRename(category.id)}
                  >
                    保存
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setEditingId(null)}
                  >
                    取消
                  </Button>
                </>
              ) : (
                <>
                  <span className="flex-1 truncate text-sm">
                    {category.name}
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      {counts.get(category.id) ?? 0}
                    </span>
                  </span>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 text-muted-foreground"
                    title="重命名"
                    onClick={() => {
                      setEditingId(category.id)
                      setEditingName(category.name)
                    }}
                  >
                    <Pencil className="size-3.5" />
                  </Button>
                  <Button
                    size="icon"
                    variant="ghost"
                    className="size-7 text-muted-foreground hover:text-destructive"
                    title="删除分类"
                    onClick={() => void handleDelete(category)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </>
              )}
            </div>
          ))}
          {uncategorized > 0 && (
            <p className="pt-1 text-xs text-muted-foreground">
              未分类：{uncategorized} 条
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ImportDialog({
  candidate,
  importing,
  onOpenChange,
  onConfirm,
}: {
  candidate: { fileName: string; data: unknown; count: number } | null
  importing: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (mode: "merge" | "replace") => void
}) {
  return (
    <Dialog open={candidate !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>导入 JSON 备份</DialogTitle>
          <DialogDescription>
            文件：{candidate?.fileName}，共 {candidate?.count ?? 0} 条网址记录。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm">
          <p>
            <span className="font-medium">合并导入</span>
            ：保留现有数据，已存在的网址（按 URL 判断）会跳过。
          </p>
          <p className="text-destructive">
            <span className="font-medium">覆盖全部</span>
            ：清空当前所有网址、分类和预览图，只保留备份里的内容。
          </p>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={importing}
            onClick={() => onOpenChange(false)}
          >
            取消
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={importing}
            onClick={() => onConfirm("merge")}
          >
            {importing && <Loader2 className="size-4 animate-spin" />}
            合并导入
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={importing}
            onClick={() => onConfirm("replace")}
          >
            覆盖全部
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
