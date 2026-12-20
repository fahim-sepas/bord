"use client"

import type { Issue, Task, TaskState } from "@bord/contracts"
import {
  ArrowClockwiseIcon,
  ChartBarHorizontalIcon,
  CheckIcon,
  DotsThreeIcon,
  GitBranchIcon,
  ListBulletsIcon,
  PlusIcon,
  QuestionIcon,
  SealQuestionIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { LeaseMeter } from "@/components/common/lease-meter"
import { Markdown } from "@/components/common/markdown"
import { Continuation } from "@/components/common/continuation"
import { QueryError } from "@/components/common/not-available"
import {
  parsePlanEntries,
  runBatchPlan,
  type BatchRetryState,
} from "@/components/issue/tasks-plan"
import { TaskDependencyTree, TaskWaterfallView } from "@/components/issue/tasks-visuals"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@/components/ui/segmented-control"
import {
  Combobox,
  ComboboxChip,
  ComboboxChips,
  ComboboxChipsInput,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxValue,
} from "@/components/ui/combobox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { api, errorMessage } from "@/lib/api"
import { timeAgo } from "@/lib/format"
import { continuationOf, countWithMore } from "@/lib/pagination"
import { IdempotencyKeys } from "@/lib/idempotency"
import { isTaskOpen, TASK_STATE_LABEL, TASK_STATE_TONE } from "@/lib/meta"
import { useInvalidateIssue, useMe, useTasks } from "@/lib/queries"
import { forgetClaim, getClaim, saveClaim } from "@/lib/task-claims"

export type TaskRunner = {
  busyId: string | null
  run: (
    taskId: string,
    action: () => Promise<unknown>,
    success: string
  ) => Promise<boolean>
}

/** Runs a task write, refreshes the issue, and reports the outcome. */
function useTaskRunner(issueKey: string): TaskRunner {
  const invalidate = useInvalidateIssue(issueKey)
  const [busyId, setBusyId] = React.useState<string | null>(null)

  const run = React.useCallback(
    async (taskId: string, action: () => Promise<unknown>, success: string) => {
      setBusyId(taskId)
      try {
        await action()
        invalidate()
        toast.success(success)
        return true
      } catch (error) {
        toast.error(errorMessage(error))
        return false
      } finally {
        setBusyId(null)
      }
    },
    [invalidate]
  )

  return { busyId, run }
}

/** Re-renders every `interval` ms so lease countdowns stay live. */
function useNow(interval = 1000) {
  const [now, setNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), interval)
    return () => window.clearInterval(id)
  }, [interval])

  return now
}

function firstLine(text: string) {
  return text.split("\n")[0].trim() || text.trim()
}

function leaseText(until: string, now: number) {
  const left = new Date(until).getTime() - now
  if (!Number.isFinite(left) || left <= 0) {
    return { text: "lease expired", expired: true }
  }
  const seconds = Math.ceil(left / 1000)
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return {
    text: minutes > 0 ? `lease ${minutes}m ${rest}s` : `lease ${rest}s`,
    expired: false,
  }
}

const TASK_ORDER: Record<TaskState, number> = {
  blocked: 0,
  claimed: 1,
  ready: 2,
  waiting: 3,
  completed: 4,
  failed: 4,
  canceled: 4,
}

function byRank(a: Task, b: Task) {
  const rank = TASK_ORDER[a.state] - TASK_ORDER[b.state]
  return rank !== 0 ? rank : a.createdAt.localeCompare(b.createdAt)
}

type TasksViewMode = "list" | "waterfall" | "tree"

function TasksPanel({ issue }: { issue: Issue }) {
  const tasksQuery = useTasks(issue.key)
  const meActor = useMe().data?.actor
  const myActorId = meActor && meActor.kind !== "system" ? meActor.boardActorId : null
  const runner = useTaskRunner(issue.key)
  const [viewMode, setViewMode] = React.useState<TasksViewMode>("list")
  const [creating, setCreating] = React.useState(false)
  const [showClosed, setShowClosed] = React.useState(false)
  const headingId = React.useId()

  const tasksPage = continuationOf(tasksQuery)
  const hasNextPage = tasksPage.hasNextPage
  const tasks = tasksQuery.data ?? []
  const sorted = [...tasks].sort(byRank)
  const openTasks = sorted.filter((task) => isTaskOpen(task.state))
  const closedTasks = sorted.filter((task) => !isTaskOpen(task.state))
  const visible = showClosed ? sorted : openTasks
  const liveTasks = tasks.filter((task) => task.state !== "canceled")
  const completed = liveTasks.filter((task) => task.state === "completed").length
  const pct = liveTasks.length === 0 ? 0 : (completed / liveTasks.length) * 100
  const held = tasks.filter((task) => task.awaitingApproval)

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2
          id={headingId}
          className="text-xs font-semibold tracking-wide text-muted-foreground uppercase"
        >
          Tasks
        </h2>
        {tasksQuery.data ? (
          <span
            className="text-[0.6875rem] text-muted-foreground tabular-nums"
            title={
              hasNextPage
                ? "Counts include loaded tasks only; more tasks may exist"
                : undefined
            }
          >
            {countWithMore(completed, hasNextPage)}/
            {countWithMore(liveTasks.length, hasNextPage)}
          </span>
        ) : null}
        {tasksQuery.data ? (
          <Progress
            value={pct}
            aria-label={
              hasNextPage
                ? "Tasks completed (based on loaded tasks)"
                : "Tasks completed"
            }
            className="w-20 gap-0"
          />
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          {tasks.length > 0 ? (
            <SegmentedControl
              aria-label="Tasks view"
              value={viewMode}
              onValueChange={(next) => {
                if (next) setViewMode(next as TasksViewMode)
              }}
            >
              <SegmentedControlIndicator />
              <SegmentedControlItem value="list" aria-label="Task list">
                <ListBulletsIcon />
                <span className="hidden sm:inline">List</span>
              </SegmentedControlItem>
              <SegmentedControlItem value="waterfall" aria-label="Task waterfall">
                <ChartBarHorizontalIcon />
                <span className="hidden sm:inline">Waterfall</span>
              </SegmentedControlItem>
              <SegmentedControlItem value="tree" aria-label="Task dependency tree">
                <GitBranchIcon />
                <span className="hidden sm:inline">Tree</span>
              </SegmentedControlItem>
            </SegmentedControl>
          ) : null}
          {tasksQuery.isError && !tasksQuery.data ? null : (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Add task"
              aria-expanded={creating}
              onClick={() => setCreating((open) => !open)}
            >
              <PlusIcon />
            </Button>
          )}
        </div>
      </div>

      {held.length > 0 ? (
        <div
          role="note"
          className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2"
        >
          <SealQuestionIcon
            className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
            aria-hidden
          />
          <p className="text-xs text-amber-900 dark:text-amber-100">
            {held.length === 1 && !hasNextPage
              ? "1 task is waiting for a person to approve it."
              : `${countWithMore(held.length, hasNextPage)} tasks are waiting for a person to approve them.`}{" "}
            <span className="text-amber-800/80 dark:text-amber-200/80">
              Agents can&apos;t start {held.length === 1 && !hasNextPage ? "it" : "them"} until approved.
            </span>
          </p>
        </div>
      ) : null}

      {creating && !(tasksQuery.isError && !tasksQuery.data) ? (
        <CreateTaskForm
          issue={issue}
          tasks={tasks}
          onClose={() => setCreating(false)}
        />
      ) : null}

      {tasksQuery.isError && !tasksQuery.data ? (
        <QueryError error={tasksQuery.error} what="Tasks" compact />
      ) : tasksQuery.isLoading ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-16 w-full rounded-lg" />
          <Skeleton className="h-16 w-full rounded-lg" />
        </div>
      ) : tasks.length === 0 && !hasNextPage ? (
        <p className="text-xs text-muted-foreground">
          No tasks yet. Break the work down so agents can pick it up.
        </p>
      ) : viewMode === "waterfall" ? (
        <div className="flex flex-col gap-2">
          {tasks.length > 0 ? (
            <TaskWaterfallView tasks={tasks} onSelectListView={() => setViewMode("list")} />
          ) : null}
          <Continuation
            query={tasksQuery}
            label="tasks"
            loadedCount={tasks.length}
            className="border-t pt-2"
          />
        </div>
      ) : viewMode === "tree" ? (
        <div className="flex flex-col gap-2">
          {tasks.length > 0 ? (
            <TaskDependencyTree tasks={tasks} onSelectListView={() => setViewMode("list")} />
          ) : null}
          <Continuation
            query={tasksQuery}
            label="tasks"
            loadedCount={tasks.length}
            className="border-t pt-2"
          />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {visible.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {visible.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    myActorId={myActorId}
                    runner={runner}
                  />
              ))}
            </ul>
          ) : null}
          {closedTasks.length > 0 ? (
            <Button
              variant="ghost"
              size="xs"
              className="self-start text-muted-foreground"
              aria-expanded={showClosed}
              onClick={() => setShowClosed((open) => !open)}
            >
              {showClosed ? "Hide" : "Show"}{" "}
              {countWithMore(closedTasks.length, hasNextPage)} closed
            </Button>
          ) : null}
          <Continuation
            query={tasksQuery}
            label="tasks"
            loadedCount={tasks.length}
            className={
              visible.length > 0 || closedTasks.length > 0 ? "border-t pt-2" : undefined
            }
          />
        </div>
      )}
    </section>
  )
}

function CreateTaskForm({
  issue,
  tasks,
  onClose,
}: {
  issue: Issue
  tasks: Task[]
  onClose: () => void
}) {
  const invalidate = useInvalidateIssue(issue.key)
  const [mode, setMode] = React.useState<"single" | "batch">("single")
  const [text, setText] = React.useState("")
  const [batchText, setBatchText] = React.useState("")
  const [chainSequentially, setChainSequentially] = React.useState(true)
  const [needs, setNeeds] = React.useState<string[]>([])
  const [claim, setClaim] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const textId = React.useId()
  const claimId = React.useId()
  const chainId = React.useId()
  const batchRetryRef = React.useRef<BatchRetryState | null>(null)
  const busyRef = React.useRef(false)
  const generationRef = React.useRef(0)
  const [taskKeys] = React.useState(() => new IdempotencyKeys())

  const waitable = tasks.filter((task) => isTaskOpen(task.state))
  const labelFor = React.useCallback(
    (id: string) => {
      const task = waitable.find((candidate) => candidate.id === id)
      return task ? firstLine(task.text) : id
    },
    [waitable]
  )

  const planEntries = React.useMemo(() => parsePlanEntries(batchText), [batchText])

  React.useEffect(() => {
    generationRef.current += 1
    batchRetryRef.current = null
    taskKeys.clear()
  }, [issue.key, taskKeys])

  React.useEffect(
    () => () => {
      generationRef.current += 1
    },
    []
  )

  function closeForm() {
    generationRef.current += 1
    batchRetryRef.current = null
    taskKeys.clear()
    onClose()
  }

  async function submit() {
    if (busyRef.current) return
    if (mode === "batch" ? planEntries.length === 0 : !text.trim()) return
    busyRef.current = true
    setBusy(true)
    const generation = generationRef.current
    try {
      if (mode === "batch") {
        const outcome = await runBatchPlan({
          issueKey: issue.key,
          rawText: batchText,
          existing: batchRetryRef.current,
          chainSequentially,
          create: (issueKey, body, { idempotencyKey }) =>
            api.tasks.create(issueKey, body, { idempotencyKey }),
        })
        if (generation !== generationRef.current) return
        if (outcome.status === "success") {
          batchRetryRef.current = null
          taskKeys.clear()
          invalidate()
          toast.success(
            `Added ${outcome.created} ${chainSequentially ? "chained" : "parallel"} task${outcome.created === 1 ? "" : "s"}`
          )
          onClose()
          return
        }
        batchRetryRef.current = outcome.plan
        if (outcome.remainingText !== null) {
          setBatchText(outcome.remainingText)
        }
        invalidate()
        toast.error(
          outcome.created > 0
            ? `Added ${outcome.created} of ${outcome.total} tasks before error: ${errorMessage(outcome.error)}`
            : errorMessage(outcome.error)
        )
        return
      }

      const value = text.trim()
      const body = { text: value, needs, claim }
      const idempotencyKey = taskKeys.key("createTask", issue.key, body)
      try {
        const created = await api.tasks.create(issue.key, body, {
          idempotencyKey,
        })
        if (generation !== generationRef.current) return
        taskKeys.reset("createTask", issue.key)
        batchRetryRef.current = null
        if (created.claim) {
          saveClaim(created.task.id, {
            epoch: created.claim.epoch,
            token: created.claim.token,
            until: created.claim.until,
          })
        }
        invalidate()
        toast.success("Task added")
        onClose()
      } catch (error) {
        if (generation !== generationRef.current) return
        taskKeys.fail(error, "createTask", issue.key)
        invalidate()
        toast.error(errorMessage(error))
      }
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
      className="flex flex-col gap-2.5 rounded-lg border p-2.5"
    >
      <div className="flex items-center justify-between gap-2">
        <SegmentedControl
          aria-label="Task creation mode"
          value={mode}
          onValueChange={(next) => {
            if (next === "single" || next === "batch") setMode(next)
          }}
        >
          <SegmentedControlIndicator />
          <SegmentedControlItem value="single">Single task</SegmentedControlItem>
          <SegmentedControlItem value="batch">Plan breakdown</SegmentedControlItem>
        </SegmentedControl>
        {mode === "batch" && planEntries.length > 0 ? (
          <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
            {planEntries.length} step{planEntries.length === 1 ? "" : "s"}
          </span>
        ) : null}
      </div>

      {mode === "single" ? (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={textId}>What should be done?</Label>
            <Textarea
              id={textId}
              autoFocus
              value={text}
              maxLength={10_000}
              placeholder="Markdown instructions for whoever picks this up…"
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <p className="text-[0.6875rem] text-muted-foreground">
              Markdown. ⌘/Ctrl + Enter to add.
            </p>
          </div>

          <div className="flex flex-col gap-1.5">
            <Combobox
              multiple
              value={needs}
              onValueChange={(next) => setNeeds(next ?? [])}
              itemToLabel={labelFor}
            >
              <ComboboxLabel>Waits for</ComboboxLabel>
              <ComboboxChips>
                <ComboboxValue>
                  {(value) =>
                    ((value as string[] | null) ?? []).map((id) => (
                      <ComboboxChip key={id} value={id}>
                        {labelFor(id)}
                      </ComboboxChip>
                    ))
                  }
                </ComboboxValue>
                <ComboboxChipsInput
                  placeholder="Add tasks…"
                  aria-label="Add a task to wait for"
                />
              </ComboboxChips>
              <ComboboxContent>
                <ComboboxEmpty>No open tasks to wait for.</ComboboxEmpty>
                <ComboboxList>
                  {waitable.map((task) => (
                    <ComboboxItem
                      key={task.id}
                      value={task.id}
                      label={firstLine(task.text)}
                    >
                      <span className="truncate">{firstLine(task.text)}</span>
                    </ComboboxItem>
                  ))}
                </ComboboxList>
              </ComboboxContent>
            </Combobox>
            <p className="text-[0.6875rem] text-muted-foreground">
              Optional. Tasks that must finish first.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <Checkbox
              id={claimId}
              checked={claim}
              onCheckedChange={(next) => setClaim(next === true)}
            />
            <Label htmlFor={claimId}>Claim it myself</Label>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={textId}>One task per line (bullets or numbered lists work)</Label>
            <Textarea
              id={textId}
              autoFocus
              value={batchText}
              disabled={busy}
              placeholder={"- Audit schema and add migration\n- Implement API handler + validation\n- Add integration tests"}
              className="min-h-24 font-mono text-xs"
              onChange={(event) => {
                if (busyRef.current) return
                const next = event.target.value
                setBatchText(next)
                if (!next.trim()) batchRetryRef.current = null
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
          </div>
          <div className="flex items-center gap-2">
            <Checkbox
              id={chainId}
              checked={chainSequentially}
              onCheckedChange={(next) => setChainSequentially(next === true)}
            />
            <Label htmlFor={chainId} className="text-xs">
              Chain sequentially (each task waits for the previous via <code className="font-mono">needs</code>)
            </Label>
          </div>
        </>
      )}

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={closeForm}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={busy || (mode === "single" ? !text.trim() : planEntries.length === 0)}
        >
          {busy ? <Spinner className="size-3.5" /> : null}
          {mode === "batch"
            ? `Create ${planEntries.length || ""} task${planEntries.length === 1 ? "" : "s"}`
            : "Add task"}
        </Button>
      </div>
    </form>
  )
}

function TaskRow({
  task,
  myActorId,
  runner,
}: {
  task: Task
  myActorId: string | null
  runner: TaskRunner
}) {
  const [dialog, setDialog] = React.useState<
    "complete" | "fail" | "block" | "cancel" | null
  >(null)

  // Rows render only once the tasks query has data on the client, so reading
  // the browser's stored claims here is safe and always current per render.
  const proof = getClaim(task.id)
  const busy = runner.busyId === task.id
  const heldByMe = myActorId !== null && task.claim?.actor === myActorId
  const canAct = heldByMe && proof !== null
  const state = task.state
  const label = task.awaitingApproval
    ? "Awaiting approval"
    : TASK_STATE_LABEL[state]
  const tone = task.awaitingApproval
    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
    : TASK_STATE_TONE[state]
  const question = task.blocked?.reason ?? null
  const asker = task.lastActor ?? task.claim?.claimedBy ?? task.createdBy

  async function claimTask() {
    await runner.run(
      task.id,
      async () => {
        const claimed = await api.tasks.claim(task.id, {})
        saveClaim(task.id, {
          epoch: claimed.epoch,
          token: claimed.token,
          until: claimed.until,
        })
      },
      "Task claimed"
    )
  }

  async function renewLease() {
    const current = getClaim(task.id)
    if (!current) {
      toast.error("The claim proof for this task is missing from this browser.")
      return
    }
    await runner.run(
      task.id,
      async () => {
        const renewed = await api.tasks.renew(task.id, {
          epoch: current.epoch,
          token: current.token,
        })
        saveClaim(task.id, {
          epoch: current.epoch,
          token: current.token,
          until: renewed.until,
        })
      },
      "Lease renewed"
    )
  }

  async function releaseTask() {
    const current = getClaim(task.id)
    if (!current) {
      toast.error("The claim proof for this task is missing from this browser.")
      return
    }
    await runner.run(
      task.id,
      async () => {
        await api.tasks.release(task.id, {
          epoch: current.epoch,
          token: current.token,
        })
        forgetClaim(task.id)
      },
      "Claim released"
    )
  }

  async function approveTask() {
    await runner.run(task.id, () => api.tasks.approve(task.id), "Task approved")
  }

  function handleMenuAction(value: string) {
    if (value === "renew") void renewLease()
    else if (value === "release") void releaseTask()
    else if (value === "cancel") setDialog("cancel")
  }

  return (
    <li className="flex flex-col gap-2 rounded-lg border p-2.5">
      <div className="flex items-start gap-2">
        <Badge className={cn("shrink-0", tone)}>{label}</Badge>
        <div className="min-w-0 flex-1">
          <p className="line-clamp-2 text-xs font-medium">
            {firstLine(task.text)}
          </p>
          {task.text.includes("\n") ? (
            <details className="mt-0.5">
              <summary className="cursor-pointer text-[0.6875rem] text-muted-foreground">
                Show instructions
              </summary>
              <Markdown className="mt-1 text-xs text-muted-foreground">{task.text}</Markdown>
            </details>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
          {busy ? <Spinner className="size-3.5" /> : null}
          {task.awaitingApproval ? (
            <>
              <Button
                size="xs"
                disabled={busy}
                data-agent-confirm="Approves a held task"
                onClick={() => void approveTask()}
              >
                <CheckIcon aria-hidden />
                Approve
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => setDialog("cancel")}
              >
                Cancel
              </Button>
            </>
          ) : null}
          {state === "ready" && !task.awaitingApproval ? (
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() => void claimTask()}
            >
              Claim
            </Button>
          ) : null}
          {canAct ? (
            <>
              <Button
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => setDialog("complete")}
              >
                Complete
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => setDialog("fail")}
              >
                Fail
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => setDialog("block")}
              >
                Ask a question
              </Button>
            </>
          ) : null}
          {state === "failed" ? (
            <Button
              variant="outline"
              size="xs"
              disabled={busy}
              onClick={() =>
                void runner.run(
                  task.id,
                  async () => {
                    await api.tasks.reopen(task.id)
                  },
                  "Reopened task"
                )
              }
            >
              <ArrowClockwiseIcon aria-hidden />
              Retry
            </Button>
          ) : null}
          {isTaskOpen(state) ? (
            <DropdownMenu onAction={handleMenuAction}>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Task actions"
                    disabled={busy}
                  />
                }
              >
                <DotsThreeIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canAct ? (
                  <>
                    <DropdownMenuItem value="renew">
                      Renew lease
                    </DropdownMenuItem>
                    <DropdownMenuItem value="release">Release</DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                ) : null}
                <DropdownMenuItem value="cancel" variant="destructive">
                  Cancel task
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <ActorName actor={task.createdBy} fallback="Someone" />
          <span aria-hidden>·</span>
          <span>{timeAgo(task.createdAt)}</span>
        </span>
        {task.claim ? (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden>·</span>
            <ActorAvatar actor={task.claim.claimedBy} size="xs" />
            <ActorName actor={task.claim.claimedBy} fallback="Someone" />
            <LeaseMeter until={task.claim.until} renewedAt={task.updatedAt} />
          </span>
        ) : null}
        {task.needs.length > 0 ? (
          <span>
            <span aria-hidden>· </span>
            waits for {task.needs.length}{" "}
            {task.needs.length === 1 ? "task" : "tasks"}
          </span>
        ) : null}
        {heldByMe && !proof ? (
          <span>
            <span aria-hidden>· </span>
            Claimed in another session
          </span>
        ) : null}
      </div>

      {state === "blocked" && question && !task.awaitingApproval ? (
        <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2">
          <div className="flex items-start gap-1.5">
            <QuestionIcon
              className="mt-px size-3.5 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden
            />
            <div className="min-w-0 flex-1">
              <p className="text-[0.6875rem] text-muted-foreground">
                <ActorName actor={asker} fallback="Someone" /> asked
              </p>
              <p className="text-xs whitespace-pre-wrap text-amber-900 dark:text-amber-100">
                {question}
              </p>
            </div>
          </div>
          <p className="mt-1.5 text-[0.6875rem] text-muted-foreground">
            Answer in the “needs input” box above to unblock it.
          </p>
        </div>
      ) : null}

      {state === "completed" && task.result ? (
        <div className="rounded-md bg-emerald-500/10 p-2">
          <p className="text-[0.6875rem] font-medium text-emerald-700 dark:text-emerald-300">
            Result
          </p>
          <p className="mt-0.5 font-mono text-xs whitespace-pre-wrap text-foreground/90">
            {task.result}
          </p>
        </div>
      ) : null}

      {(state === "failed" || state === "canceled") && task.reason ? (
        <div className="rounded-md bg-muted p-2">
          <p className="text-[0.6875rem] font-medium text-muted-foreground">
            Reason
          </p>
          <p className="mt-0.5 text-xs whitespace-pre-wrap text-muted-foreground">
            {task.reason}
          </p>
        </div>
      ) : null}

      <PromptDialog
        open={dialog === "complete"}
        onOpenChange={(open) => setDialog(open ? "complete" : null)}
        title="Complete task"
        description="Proof of what was done. Required."
        label="Result"
        placeholder="Commit, test output, links…"
        submitLabel="Complete"
        busy={busy}
        onSubmit={async (result) => {
          const current = getClaim(task.id)
          if (!current) {
            toast.error(
              "The claim proof for this task is missing from this browser."
            )
            return false
          }
          return runner.run(
            task.id,
            async () => {
              await api.tasks.complete(task.id, {
                epoch: current.epoch,
                token: current.token,
                result,
              })
              forgetClaim(task.id)
            },
            "Task completed"
          )
        }}
      />

      <PromptDialog
        open={dialog === "fail"}
        onOpenChange={(open) => setDialog(open ? "fail" : null)}
        title="Fail task"
        description="Say why this can't be done."
        label="Reason"
        placeholder="What went wrong?"
        submitLabel="Fail task"
        submitVariant="destructive"
        busy={busy}
        onSubmit={async (reason) => {
          const current = getClaim(task.id)
          if (!current) {
            toast.error(
              "The claim proof for this task is missing from this browser."
            )
            return false
          }
          return runner.run(
            task.id,
            async () => {
              await api.tasks.fail(task.id, {
                epoch: current.epoch,
                token: current.token,
                reason,
              })
              forgetClaim(task.id)
            },
            "Task failed"
          )
        }}
      />

      <PromptDialog
        open={dialog === "block"}
        onOpenChange={(open) => setDialog(open ? "block" : null)}
        title="Ask a question"
        description="The task stays blocked until a person answers."
        label="Question for a person"
        placeholder="What do you need to know?"
        submitLabel="Ask a question"
        busy={busy}
        onSubmit={async (text) => {
          const current = getClaim(task.id)
          return runner.run(
            task.id,
            () =>
              api.tasks.block(task.id, {
                question: text,
                ...(current
                  ? { epoch: current.epoch, token: current.token }
                  : {}),
              }),
            "Question posted"
          )
        }}
      />

      <PromptDialog
        open={dialog === "cancel"}
        onOpenChange={(open) => setDialog(open ? "cancel" : null)}
        title="Cancel task"
        description="Closed tasks stay in the list under “Show closed”."
        label="Reason"
        placeholder="Why is this task no longer needed?"
        submitLabel="Cancel task"
        submitVariant="destructive"
        busy={busy}
        onSubmit={(reason) =>
          runner.run(
            task.id,
            () => api.tasks.cancel(task.id, { reason }),
            "Task canceled"
          )
        }
      />
    </li>
  )
}

function PromptDialog({
  open,
  onOpenChange,
  title,
  description,
  label,
  placeholder,
  submitLabel,
  submitVariant = "default",
  maxLength = 1000,
  busy,
  onSubmit,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: string
  label: string
  placeholder?: string
  submitLabel: string
  submitVariant?: "default" | "destructive"
  maxLength?: number
  busy: boolean
  onSubmit: (value: string) => Promise<boolean>
}) {
  const id = React.useId()
  const [value, setValue] = React.useState("")
  const [pending, setPending] = React.useState(false)

  const working = pending || busy
  const disabled = working || value.trim().length === 0

  function changeOpen(next: boolean) {
    if (working) return
    if (!next) {
      setValue("")
      setPending(false)
    }
    onOpenChange(next)
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (disabled) return
    setPending(true)
    const close = await onSubmit(value.trim())
    setPending(false)
    if (close) {
      setValue("")
      onOpenChange(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? (
            <DialogDescription>{description}</DialogDescription>
          ) : null}
        </DialogHeader>
        <form onSubmit={handleSubmit} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id}>{label}</Label>
            <Textarea
              id={id}
              value={value}
              placeholder={placeholder}
              maxLength={maxLength}
              disabled={working}
              onChange={(event) => setValue(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={working}
              onClick={() => changeOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              size="sm"
              variant={submitVariant}
              disabled={disabled}
              data-agent-confirm={
                submitVariant === "destructive" ? submitLabel : undefined
              }
            >
              {pending ? <Spinner className="size-3.5" /> : null}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { TasksPanel, useTaskRunner, useNow, firstLine, leaseText }
