import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react"
import {
  CalendarDays,
  Check,
  Clock,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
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
import { Textarea } from "@/components/ui/textarea"
import { api } from "@/lib/api"
import { cn } from "@/lib/utils"
import type { Todo } from "@/types"

type TodoFilter = "all" | "active" | "done"

const MAX_TITLE_LEN = 200
const MAX_NOTE_LEN = 2000

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback
}

function localDateString(date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

function formatAddedAt(ts: number): string {
  const date = new Date(ts * 1000)
  const now = new Date()
  const mm = String(date.getMonth() + 1).padStart(2, "0")
  const dd = String(date.getDate()).padStart(2, "0")
  const hh = String(date.getHours()).padStart(2, "0")
  const mi = String(date.getMinutes()).padStart(2, "0")
  return date.getFullYear() === now.getFullYear()
    ? `${mm}-${dd} ${hh}:${mi}`
    : `${date.getFullYear()}-${mm}-${dd} ${hh}:${mi}`
}

function sortTodos(todos: Todo[]): Todo[] {
  return [...todos].sort((a, b) => {
    if (a.done !== b.done) return a.done ? 1 : -1
    if (a.done) {
      return (b.completed_at ?? b.updated_at) - (a.completed_at ?? a.updated_at)
    }
    if (a.due_date !== b.due_date) {
      if (!a.due_date) return 1
      if (!b.due_date) return -1
      return a.due_date.localeCompare(b.due_date)
    }
    return b.created_at - a.created_at
  })
}

function dueMeta(
  due: string,
  done: boolean,
): { label: string; className: string } {
  const today = localDateString()
  const parts = due.split("-")
  const short = parts.length === 3 ? `${parts[1]}-${parts[2]}` : due
  const sameYear = parts[0] === today.slice(0, 4)
  const display = sameYear ? short : due
  if (done) {
    return {
      label: display,
      className: "bg-muted text-muted-foreground",
    }
  }
  if (due < today) {
    return {
      label: `已逾期 · ${display}`,
      className: "bg-red-100 text-red-700",
    }
  }
  if (due === today) {
    return {
      label: "今天到期",
      className: "bg-amber-100 text-amber-800",
    }
  }
  return {
    label: display,
    className: "bg-slate-100 text-slate-600",
  }
}

function TodoFilterPill({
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
      aria-pressed={active}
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

export function TodoListPanel({ active }: { active?: boolean }) {
  const [todos, setTodos] = useState<Todo[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)

  const [search, setSearch] = useState("")
  const [filter, setFilter] = useState<TodoFilter>("all")
  const [newTitle, setNewTitle] = useState("")
  const [newDue, setNewDue] = useState("")
  const [creating, setCreating] = useState(false)
  const [toggling, setToggling] = useState<Set<string>>(new Set())

  const [formOpen, setFormOpen] = useState(false)
  const [editingTodo, setEditingTodo] = useState<Todo | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<Todo | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [clearOpen, setClearOpen] = useState(false)
  const [clearing, setClearing] = useState(false)

  const addRef = useRef<HTMLInputElement>(null)

  const refreshAll = useCallback(async () => {
    try {
      const result = await api.listTodos()
      setTodos(sortTodos(result.todos))
      setLoadError(null)
    } catch (error) {
      setLoadError(errorMessage(error, "加载待办失败"))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refreshAll()
  }, [refreshAll])

  useEffect(() => {
    if (active) addRef.current?.focus({ preventScroll: true })
  }, [active])

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (creating) return
    const title = newTitle.trim()
    if (!title) return
    setCreating(true)
    try {
      const created = await api.createTodo({
        title,
        due_date: newDue || null,
      })
      setTodos((previous) => sortTodos([...previous, created]))
      setNewTitle("")
      setNewDue("")
      addRef.current?.focus()
    } catch (error) {
      toast.error(errorMessage(error, "添加待办失败"))
    } finally {
      setCreating(false)
    }
  }

  async function handleToggle(todo: Todo) {
    if (toggling.has(todo.id)) return
    setToggling((previous) => new Set(previous).add(todo.id))
    try {
      const updated = await api.updateTodo(todo.id, { done: !todo.done })
      setTodos((previous) =>
        sortTodos(
          previous.map((item) => (item.id === updated.id ? updated : item)),
        ),
      )
    } catch (error) {
      toast.error(errorMessage(error, "更新待办失败"))
    } finally {
      setToggling((previous) => {
        const next = new Set(previous)
        next.delete(todo.id)
        return next
      })
    }
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await api.deleteTodo(deleteTarget.id)
      setTodos((previous) =>
        previous.filter((item) => item.id !== deleteTarget.id),
      )
      toast.success("已删除待办", { description: deleteTarget.title })
      setDeleteTarget(null)
    } catch (error) {
      toast.error(errorMessage(error, "删除失败"))
    } finally {
      setDeleting(false)
    }
  }

  async function confirmClearCompleted() {
    if (clearing) return
    setClearing(true)
    try {
      const result = await api.clearCompletedTodos()
      setTodos((previous) => previous.filter((item) => !item.done))
      toast.success(
        result.deleted > 0
          ? `已清理 ${result.deleted} 项已完成待办`
          : "没有已完成的待办",
      )
      setClearOpen(false)
    } catch (error) {
      toast.error(errorMessage(error, "清理失败"))
    } finally {
      setClearing(false)
    }
  }

  const summary = useMemo(
    () => ({
      total: todos.length,
      active: todos.filter((todo) => !todo.done).length,
      done: todos.filter((todo) => todo.done).length,
    }),
    [todos],
  )

  const filteredTodos = useMemo(() => {
    const query = search.trim().toLowerCase()
    return todos.filter((todo) => {
      if (filter === "active" && todo.done) return false
      if (filter === "done" && !todo.done) return false
      if (!query) return true
      return `${todo.title}\n${todo.note}`.toLowerCase().includes(query)
    })
  }, [todos, search, filter])

  function openCreate() {
    setEditingTodo(null)
    setFormOpen(true)
  }

  function openEdit(todo: Todo) {
    setEditingTodo(todo)
    setFormOpen(true)
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button onClick={openCreate}>
          <Plus className="size-4" />
          新增待办
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          disabled={summary.done === 0}
          onClick={() => setClearOpen(true)}
          title="删除所有已完成的待办"
        >
          <Trash2 className="size-3.5" />
          清理已完成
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

      <form onSubmit={handleCreate} className="flex flex-col gap-2 sm:flex-row">
        <Input
          ref={addRef}
          value={newTitle}
          onChange={(event) => setNewTitle(event.target.value)}
          placeholder="输入待办事项，按回车快速添加…"
          maxLength={MAX_TITLE_LEN}
          className="sm:flex-1"
          aria-label="待办标题"
        />
        <Input
          type="date"
          value={newDue}
          onChange={(event) => setNewDue(event.target.value)}
          className="sm:w-[160px]"
          title="截止日期（可选）"
          aria-label="截止日期（可选）"
        />
        <Button type="submit" disabled={creating || !newTitle.trim()}>
          {creating ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <Plus className="size-4" />
          )}
          添加
        </Button>
      </form>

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
      ) : summary.total === 0 ? (
        <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed py-12 text-center text-sm text-muted-foreground">
          <Check className="size-8 opacity-50" />
          <div className="space-y-1">
            <p className="font-medium text-foreground">还没有待办事项</p>
            <p>在上方输入标题即可添加，可设置截止日期与备注。</p>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="搜索待办标题或备注…"
                className="pl-8"
                aria-label="搜索待办"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                  aria-label="清空搜索"
                >
                  <X className="size-4" />
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <TodoFilterPill
                active={filter === "all"}
                label={`全部 ${summary.total}`}
                onClick={() => setFilter("all")}
              />
              <TodoFilterPill
                active={filter === "active"}
                label={`未完成 ${summary.active}`}
                onClick={() => setFilter("active")}
              />
              <TodoFilterPill
                active={filter === "done"}
                label={`已完成 ${summary.done}`}
                onClick={() => setFilter("done")}
              />
            </div>
          </div>

          {filteredTodos.length === 0 ? (
            <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">
              {search.trim()
                ? `没有匹配「${search.trim()}」的待办`
                : filter === "active"
                  ? "没有未完成的待办"
                  : "没有已完成的待办"}
            </div>
          ) : (
            <div className="space-y-2">
              {filteredTodos.map((todo) => (
                <TodoRow
                  key={todo.id}
                  todo={todo}
                  busy={toggling.has(todo.id)}
                  onToggle={(item) => void handleToggle(item)}
                  onEdit={openEdit}
                  onDelete={setDeleteTarget}
                />
              ))}
            </div>
          )}
        </>
      )}

      <TodoFormDialog
        open={formOpen}
        todo={editingTodo}
        onOpenChange={(open) => {
          setFormOpen(open)
          if (!open) setEditingTodo(null)
        }}
        onSaved={(updated) => {
          setTodos((previous) =>
            sortTodos(
              previous.map((item) =>
                item.id === updated.id ? updated : item,
              ),
            ),
          )
        }}
      />

      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>删除待办</DialogTitle>
            <DialogDescription>
              将删除待办「{deleteTarget?.title}」，删除后无法恢复。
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
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={clearOpen}
        onOpenChange={(open) => {
          if (!open && !clearing) setClearOpen(false)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>清理已完成待办</DialogTitle>
            <DialogDescription>
              将删除全部 {summary.done} 项已完成的待办，未完成的待办不受影响。此操作无法恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={clearing}
              onClick={() => setClearOpen(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={clearing}
              onClick={() => void confirmClearCompleted()}
            >
              {clearing ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Trash2 className="size-4" />
              )}
              清理已完成
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function TodoRow({
  todo,
  busy,
  onToggle,
  onEdit,
  onDelete,
}: {
  todo: Todo
  busy: boolean
  onToggle: (todo: Todo) => void
  onEdit: (todo: Todo) => void
  onDelete: (todo: Todo) => void
}) {
  const due = todo.due_date ? dueMeta(todo.due_date, todo.done) : null
  return (
    <div
      className={cn(
        "flex items-start gap-3 rounded-xl border bg-card px-3 py-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-shadow hover:shadow-[0_8px_18px_-12px_rgba(15,23,42,0.22)]",
        todo.done && "bg-muted/40",
      )}
    >
      <button
        type="button"
        onClick={() => onToggle(todo)}
        disabled={busy}
        aria-pressed={todo.done}
        aria-label={
          todo.done ? `标记「${todo.title}」为未完成` : `标记「${todo.title}」已完成`
        }
        title={todo.done ? "标记为未完成" : "标记为已完成"}
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60",
          todo.done
            ? "border-primary bg-primary text-primary-foreground"
            : "border-muted-foreground/40 hover:border-primary",
        )}
      >
        {busy ? (
          <Loader2 className="size-3 animate-spin" />
        ) : (
          todo.done && <Check className="size-3.5" />
        )}
      </button>
      <div className="min-w-0 flex-1 space-y-1">
        <p
          className={cn(
            "text-sm font-medium break-words",
            todo.done && "text-muted-foreground line-through",
          )}
        >
          {todo.title}
        </p>
        {todo.note && (
          <p
            className="line-clamp-2 text-xs whitespace-pre-wrap text-muted-foreground"
            title={todo.note}
          >
            {todo.note}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-1.5">
          {due && (
            <span
              title={`截止日期：${todo.due_date}`}
              className={cn(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium",
                due.className,
              )}
            >
              <CalendarDays className="size-3" />
              {due.label}
            </span>
          )}
          <span
            title={`添加时间：${new Date(todo.created_at * 1000).toLocaleString()}`}
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
          >
            <Clock className="size-3" />
            添加于 {formatAddedAt(todo.created_at)}
          </span>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground hover:text-foreground"
          title="编辑"
          aria-label={`编辑 ${todo.title}`}
          onClick={() => onEdit(todo)}
        >
          <Pencil className="size-3.5" />
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="size-7 text-muted-foreground hover:bg-red-50 hover:text-red-600"
          title="删除"
          aria-label={`删除 ${todo.title}`}
          onClick={() => onDelete(todo)}
        >
          <Trash2 className="size-3.5" />
        </Button>
      </div>
    </div>
  )
}

function TodoFormDialog({
  open,
  todo,
  onOpenChange,
  onSaved,
}: {
  open: boolean
  todo: Todo | null
  onOpenChange: (open: boolean) => void
  onSaved: (todo: Todo) => void
}) {
  const [title, setTitle] = useState("")
  const [note, setNote] = useState("")
  const [dueDate, setDueDate] = useState("")
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setTitle(todo?.title ?? "")
    setNote(todo?.note ?? "")
    setDueDate(todo?.due_date ?? "")
    setError(null)
  }, [open, todo])

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving) return
    const trimmed = title.trim()
    if (!trimmed) {
      setError("请输入待办标题")
      return
    }
    if (trimmed.length > MAX_TITLE_LEN) {
      setError(`标题不能超过 ${MAX_TITLE_LEN} 个字符`)
      return
    }
    if (note.trim().length > MAX_NOTE_LEN) {
      setError(`备注不能超过 ${MAX_NOTE_LEN} 个字符`)
      return
    }
    setSaving(true)
    setError(null)
    try {
      let saved: Todo
      if (todo) {
        saved = await api.updateTodo(todo.id, {
          title: trimmed,
          note,
          due_date: dueDate || null,
        })
        toast.success("已保存修改")
      } else {
        saved = await api.createTodo({
          title: trimmed,
          note,
          due_date: dueDate || null,
        })
        toast.success("已新增待办", { description: saved.title })
      }
      onSaved(saved)
      onOpenChange(false)
    } catch (err) {
      setError(errorMessage(err, "保存失败"))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <form onSubmit={handleSubmit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>{todo ? "编辑待办" : "新增待办"}</DialogTitle>
            <DialogDescription>
              填写待办标题，可补充备注与截止日期。
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <label
              htmlFor="todo-title-input"
              className="text-xs text-muted-foreground"
            >
              标题
            </label>
            <Input
              id="todo-title-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="例如：整理这周的搜索词"
              autoFocus
              maxLength={MAX_TITLE_LEN + 30}
            />
            <div className="flex justify-between text-[11px] text-muted-foreground">
              <span>1~{MAX_TITLE_LEN} 个字符</span>
              <span className="tabular-nums">
                {title.trim().length}/{MAX_TITLE_LEN}
              </span>
            </div>
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="todo-due-input"
              className="text-xs text-muted-foreground"
            >
              截止日期（可选）
            </label>
            <div className="flex items-center gap-2">
              <Input
                id="todo-due-input"
                type="date"
                value={dueDate}
                onChange={(event) => setDueDate(event.target.value)}
                className="flex-1"
              />
              {dueDate && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="text-muted-foreground"
                  onClick={() => setDueDate("")}
                >
                  清除日期
                </Button>
              )}
            </div>
          </div>
          <div className="space-y-1.5">
            <label
              htmlFor="todo-note-input"
              className="text-xs text-muted-foreground"
            >
              备注（可选）
            </label>
            <Textarea
              id="todo-note-input"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="补充说明、链接或步骤…"
              rows={3}
            />
          </div>
          {error && (
            <div className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
              <p>{error}</p>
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
              ) : todo ? (
                <Check className="size-4" />
              ) : (
                <Plus className="size-4" />
              )}
              {todo ? "保存" : "新增"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
