"use client"

import type { PulseAttentionItem, PulseAttentionKind, Task } from "@bord/contracts"
import {
  ArrowBendUpLeftIcon,
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  CheckCircleIcon,
  CheckIcon,
  CopyIcon,
  CrosshairIcon,
  GitBranchIcon,
  LightningIcon,
  QuestionIcon,
  SealCheckIcon,
  SparkleIcon,
  WarningCircleIcon,
  XIcon,
} from "@phosphor-icons/react"
import { useQueryClient } from "@tanstack/react-query"
import { useShortcut } from "@ui-sdk/react/shortcuts"
import { cn } from "cn"
import Link from "next/link"
import { useRouter } from "next/navigation"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Continuation } from "@/components/common/continuation"
import { IssueHoverLink } from "@/components/common/issue-hover-card"
import { LabelChip } from "@/components/common/label-chip"
import { Markdown } from "@/components/common/markdown"
import { QueryError } from "@/components/common/not-available"
import { PriorityIcon } from "@/components/common/priority-icon"
import { MentionTextarea } from "@/components/issue/comment-composer"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Kbd } from "@/components/ui/kbd"
import { Label } from "@/components/ui/label"
import { Meter, MeterIndicator, MeterTrack } from "@/components/ui/meter"
import { Resizable, ResizableHandle, ResizablePanel } from "@/components/ui/resizable"
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@/components/ui/segmented-control"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { buildAgentBrief } from "@/lib/agent-brief"
import { api, errorMessage } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { fullDateTime, timeAgo } from "@/lib/format"
import { IdempotencyKeys } from "@/lib/idempotency"
import {
  keys,
  useApproveTask,
  useCancelTask,
  useIssue,
  usePrefetchIssue,
  useProjects,
  usePulse,
  useTasks,
  useUsers,
} from "@/lib/queries"

type DeckFilter = "all" | PulseAttentionKind

const KIND_META: Record<
  PulseAttentionKind,
  {
    label: string
    short: string
    accent: string
    badge: string
    icon: React.ComponentType<{ className?: string; weight?: "bold" | "fill" | "regular" }>
  }
> = {
  question: {
    label: "Needs input",
    short: "Questions",
    accent: "border-l-amber-500",
    badge: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
    icon: QuestionIcon,
  },
  approval: {
    label: "Awaiting approval",
    short: "Approvals",
    accent: "border-l-violet-500",
    badge: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
    icon: SealCheckIcon,
  },
  review: {
    label: "Ready to verify",
    short: "Review",
    accent: "border-l-emerald-500",
    badge: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    icon: CheckCircleIcon,
  },
  failed: {
    label: "Failed task",
    short: "Failed",
    accent: "border-l-destructive",
    badge: "bg-destructive/15 text-destructive",
    icon: WarningCircleIcon,
  },
}

const QUICK_REPLIES = [
  "Go ahead with the simpler option and add tests.",
  "Proceed as proposed — looks right.",
  "Keep scope minimal for this issue and note follow-ups.",
]

const MAX_TASK_TEXT = 10_000
const DESKTOP_MEDIA = "(min-width: 768px)"

function subscribeDesktop(onChange: () => void) {
  const mq = window.matchMedia(DESKTOP_MEDIA)
  mq.addEventListener("change", onChange)
  return () => mq.removeEventListener("change", onChange)
}

function getDesktopSnapshot() {
  return window.matchMedia(DESKTOP_MEDIA).matches
}

function getDesktopServerSnapshot() {
  return true
}

function useIsDesktop() {
  return React.useSyncExternalStore(
    subscribeDesktop,
    getDesktopSnapshot,
    getDesktopServerSnapshot
  )
}

/** Tracks recent `g` presses so standalone shortcuts like `a` don't collide with `G A`. */
function useAfterGPrefix(windowMs = 1200) {
  const lastGAt = React.useRef(0)

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.key.toLowerCase() === "g") {
        lastGAt.current = Date.now()
      }
    }
    window.addEventListener("keydown", onKeyDown, { capture: true })
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true })
  }, [])

  return React.useCallback(() => Date.now() - lastGAt.current < windowMs, [windowMs])
}

function firstLine(text: string) {
  return text.split("\n")[0]?.trim() || text.trim()
}

export function FocusView() {
  const router = useRouter()
  const isDesktop = useIsDesktop()
  const [deck, setDeck] = React.useState<DeckFilter>("all")
  const [project, setProject] = React.useState<string>("all")
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const { data: projects = [] } = useProjects()
  const pulse = usePulse(project === "all" ? undefined : project)
  const prefetch = usePrefetchIssue()

  const allItems = React.useMemo(() => pulse.data?.attention ?? [], [pulse.data])
  const filtered = React.useMemo(
    () => (deck === "all" ? allItems : allItems.filter((item) => item.kind === deck)),
    [allItems, deck]
  )

  const selected = React.useMemo(() => {
    if (filtered.length === 0) return null
    return filtered.find((item) => item.id === selectedId) ?? filtered[0]!
  }, [filtered, selectedId])

  const selectedIndex = selected ? filtered.findIndex((i) => i.id === selected.id) : -1

  React.useEffect(() => {
    if (selected) prefetch(selected.issue.key, undefined, { now: true })
    const next = filtered[selectedIndex + 1]
    if (next) prefetch(next.issue.key, undefined, { now: true })
  }, [filtered, prefetch, selected, selectedIndex])

  const stepSelection = React.useCallback(
    (delta: number) => {
      if (filtered.length === 0) return
      const next = Math.max(0, Math.min(filtered.length - 1, selectedIndex + delta))
      setSelectedId(filtered[next]!.id)
    },
    [filtered, selectedIndex]
  )

  const advanceAfterResolve = React.useCallback(() => {
    if (filtered.length <= 1) {
      setSelectedId(null)
      return
    }
    const next = filtered[selectedIndex + 1] ?? filtered[selectedIndex - 1]
    setSelectedId(next?.id ?? null)
  }, [filtered, selectedIndex])

  useShortcut("j", () => stepSelection(1), {
    description: "Next decision item",
    repeat: true,
  })
  useShortcut("k", () => stepSelection(-1), {
    description: "Previous decision item",
    repeat: true,
  })
  useShortcut(
    "o",
    () => {
      if (selected) router.push(`/issues/${selected.issue.key}`)
    },
    { description: "Open selected issue" }
  )

  const counts = React.useMemo(() => {
    const map: Record<DeckFilter, number> = {
      all: allItems.length,
      question: 0,
      approval: 0,
      review: 0,
      failed: 0,
    }
    for (const item of allItems) map[item.kind]++
    return map
  }, [allItems])

  const projectItems = React.useMemo(
    () => [
      { value: "all", label: "All projects" },
      ...projects.map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` })),
    ],
    [projects]
  )

  const summary = pulse.data?.summary

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 md:px-5">
        <div className="flex items-center gap-2">
          <CrosshairIcon className="size-4 text-primary" weight="duotone" aria-hidden />
          <h1 className="text-sm font-semibold">Focus Mode</h1>
          {pulse.data ? (
            <Badge variant={allItems.length > 0 ? "default" : "secondary"} className="tabular-nums">
              {allItems.length} waiting
            </Badge>
          ) : null}
        </div>

        <SegmentedControl
          aria-label="Decision queue filter"
          value={deck}
          onValueChange={(next) => {
            if (next) setDeck(next as DeckFilter)
          }}
          className="ml-1"
        >
          <SegmentedControlIndicator />
          {(["all", "question", "approval", "review", "failed"] as const).map((kind) => (
            <SegmentedControlItem key={kind} value={kind}>
              <span>{kind === "all" ? "All" : KIND_META[kind].short}</span>
              {counts[kind] > 0 ? (
                <span className="rounded-sm bg-foreground/10 px-1 text-[0.625rem] tabular-nums">
                  {counts[kind]}
                </span>
              ) : null}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>

        <div className="ml-auto flex flex-wrap items-center gap-3">
          {summary ? (
            <div className="hidden items-center gap-2.5 rounded-lg border bg-muted/30 px-2.5 py-1 text-[0.6875rem] xl:flex">
              <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    summary.activeLeases > 0 ? "bg-emerald-500 animate-pulse" : "bg-muted-foreground/40"
                  )}
                  aria-hidden
                />
                <strong className="font-medium text-foreground tabular-nums">
                  {summary.activeLeases}
                </strong>{" "}
                active
              </span>
              <span aria-hidden className="text-border">
                |
              </span>
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">Fleet flow</span>
                <Meter
                  value={summary.autonomyPercent}
                  min={0}
                  max={100}
                  aria-label={`Fleet autonomy flow ${summary.autonomyPercent}%`}
                  className="w-16 gap-0"
                >
                  <MeterTrack className="h-1.5">
                    <MeterIndicator
                      className={cn(
                        summary.autonomyPercent >= 75
                          ? "bg-emerald-500"
                          : summary.autonomyPercent >= 45
                            ? "bg-amber-500"
                            : "bg-destructive"
                      )}
                    />
                  </MeterTrack>
                </Meter>
                <span className="font-mono text-foreground tabular-nums">
                  {summary.autonomyPercent}%
                </span>
              </div>
            </div>
          ) : null}

          <Select
            items={projectItems}
            value={project}
            onValueChange={(val) => setProject(typeof val === "string" ? val : "all")}
          >
            <SelectTrigger size="sm" aria-label="Filter focus queue by project" className="min-w-36">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projectItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </header>

      {pulse.isPending ? (
        <FocusSkeleton />
      ) : pulse.isError ? (
        <QueryError error={pulse.error} what="Focus queue" className="m-6" />
      ) : filtered.length === 0 ? (
        <Empty className="m-6 flex-1 border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SparkleIcon />
            </EmptyMedia>
            <EmptyTitle>
              {allItems.length === 0 ? "Zero humans blocking agents" : "Nothing in this deck"}
            </EmptyTitle>
            <EmptyDescription>
              {allItems.length === 0
                ? summary && summary.activeLeases > 0
                  ? `${summary.activeLeases} agent ${summary.activeLeases === 1 ? "task is" : "tasks are"} actively running smoothly. Questions, approvals, and finished reviews will surface here automatically.`
                  : "No blocked questions, pending approvals, failed tasks, or issues waiting for your sign-off."
                : "Switch decks above to review other waiting items."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent className="flex-row justify-center">
            {deck !== "all" ? (
              <Button variant="outline" size="sm" onClick={() => setDeck("all")}>
                Show all ({allItems.length})
              </Button>
            ) : null}
            <Button variant="outline" size="sm" render={<Link href="/agents" />}>
              View Agent Fleet
            </Button>
          </EmptyContent>
        </Empty>
      ) : (() => {
        const queueHeader = (
          <div className="flex items-center justify-between border-b bg-muted/25 px-3 py-1.5 text-[0.6875rem] text-muted-foreground">
            <span>Ranked by leverage &amp; wait time</span>
            <span className="inline-flex items-center gap-1">
              <Kbd>J</Kbd>
              <Kbd>K</Kbd>
              <span>navigate</span>
            </span>
          </div>
        )

        const queueList = (
          <ul
            aria-label="Human decision queue"
            className="flex min-h-0 flex-1 flex-col divide-y divide-border/60 overflow-y-auto"
          >
            {filtered.map((item) => {
              const active = selected?.id === item.id
              const meta = KIND_META[item.kind]
              const Icon = meta.icon
              const actor =
                item.task?.lastActor ?? item.task?.claim?.claimedBy ?? item.task?.createdBy ?? null
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    onMouseEnter={() => prefetch(item.issue.key)}
                    aria-current={active ? "true" : undefined}
                    className={cn(
                      "flex w-full flex-col gap-1.5 border-l-2 px-3.5 py-3 text-left transition-colors outline-none",
                      meta.accent,
                      active
                        ? "bg-accent/70 text-foreground"
                        : "hover:bg-muted/50 focus-visible:bg-muted/50"
                    )}
                  >
                    <div className="flex items-center gap-1.5 text-[0.6875rem]">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-[0.625rem] font-semibold",
                          meta.badge
                        )}
                      >
                        <Icon className="size-3" weight="bold" aria-hidden />
                        {meta.label}
                      </span>
                      {item.leverage > 0 ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-foreground/8 px-1.5 py-0.5 text-[0.625rem] font-medium text-foreground tabular-nums">
                          <LightningIcon className="size-2.5 text-amber-500" weight="fill" aria-hidden />
                          {item.kind === "review"
                            ? `${item.leverage} proof${item.leverage === 1 ? "" : "s"}`
                            : `unblocks ${item.leverage}`}
                        </span>
                      ) : null}
                      <span
                        className="ml-auto text-[0.6875rem] text-muted-foreground tabular-nums"
                        title={fullDateTime(item.waitingSince)}
                      >
                        {timeAgo(item.waitingSince)}
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 text-xs">
                      <PriorityIcon priority={item.issue.priority} className="size-3.5 shrink-0" />
                      <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground">
                        {item.issue.key}
                      </span>
                      <span className="truncate font-medium">{item.issue.title}</span>
                    </div>

                    {item.kind === "question" && item.task?.blocked?.reason ? (
                      <p className="line-clamp-2 text-xs text-amber-900/90 dark:text-amber-100/90">
                        “{item.task.blocked.reason}”
                      </p>
                    ) : item.kind === "approval" && item.task ? (
                      <p className="line-clamp-2 text-xs text-muted-foreground">
                        {firstLine(item.task.text)}
                      </p>
                    ) : item.kind === "failed" && item.task?.reason ? (
                      <p className="line-clamp-2 text-xs text-destructive/90">
                        {item.task.reason}
                      </p>
                    ) : item.kind === "review" && item.completedTasks[0]?.result ? (
                      <p className="line-clamp-2 font-mono text-[0.6875rem] text-muted-foreground">
                        {firstLine(item.completedTasks[0].result)}
                      </p>
                    ) : null}

                    {actor ? (
                      <div className="flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
                        <ActorAvatar actor={actor} size="xs" />
                        <ActorName actor={actor} />
                      </div>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        )

        const workbench = selected ? (
          <DecisionWorkbench
            key={selected.id}
            item={selected}
            onResolved={advanceAfterResolve}
          />
        ) : null

        return isDesktop ? (
          <Resizable autoSaveId="bord.focus.split" className="min-h-0 flex-1">
            <ResizablePanel id="focus-queue" defaultSize={38} minSize={24} maxSize={58}>
              {queueHeader}
              {queueList}
            </ResizablePanel>

            <ResizableHandle aria-label="Resize decision queue and workbench" />

            <ResizablePanel id="focus-workbench" defaultSize={62} minSize={40}>
              {workbench}
            </ResizablePanel>
          </Resizable>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div className="flex max-h-60 shrink-0 flex-col border-b">
              {queueHeader}
              {queueList}
            </div>
            <div className="flex min-h-0 flex-1 flex-col">{workbench}</div>
          </div>
        )
      })()}
    </div>
  )
}

function DecisionWorkbench({
  item,
  onResolved,
}: {
  item: PulseAttentionItem
  onResolved: () => void
}) {
  const issueQuery = useIssue(item.issue.key)
  const tasksQuery = useTasks(item.issue.key)
  const { data: users = [] } = useUsers()
  const meta = KIND_META[item.kind]
  const Icon = meta.icon
  const fullIssue = issueQuery.data

  async function copyBrief() {
    if (!fullIssue || tasksQuery.data === undefined) return
    const loadedTasks = tasksQuery.data
    const brief = buildAgentBrief(fullIssue, loadedTasks)
    const copied = await copyText(brief)
    if (copied) {
      toast.success(`Copied agent brief for ${fullIssue.key}`, {
        description: tasksQuery.hasNextPage
          ? `Includes only the ${loadedTasks.length} loaded tasks.`
          : undefined,
      })
    } else toast.error("Couldn't copy agent brief")
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-5 py-3">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[0.6875rem] font-semibold",
            meta.badge
          )}
        >
          <Icon className="size-3.5" weight="bold" aria-hidden />
          {meta.label}
        </span>
        <IssueHoverLink issueKey={item.issue.key} className="font-mono text-xs text-foreground">
          {item.issue.key}
        </IssueHoverLink>
        {item.leverage > 0 ? (
          <Badge variant="outline" className="gap-1 text-[0.6875rem]">
            <GitBranchIcon className="size-3" aria-hidden />
            {item.kind === "review"
              ? `${item.leverage} completed task${item.leverage === 1 ? "" : "s"}`
              : `${item.leverage} downstream task${item.leverage === 1 ? "" : "s"} waiting`}
          </Badge>
        ) : null}
        <div className="ml-auto flex items-center gap-1.5">
          {fullIssue ? (
            <Button
              variant="ghost"
              size="xs"
              disabled={tasksQuery.data === undefined}
              title={
                tasksQuery.data === undefined
                  ? "Loading tasks…"
                  : tasksQuery.hasNextPage
                    ? `Copies only the ${tasksQuery.data.length} loaded tasks`
                    : undefined
              }
              onClick={() => void copyBrief()}
            >
              <CopyIcon />
              Copy agent brief
            </Button>
          ) : null}
          <Button variant="outline" size="xs" render={<Link href={`/issues/${item.issue.key}`} />}>
            <ArrowSquareOutIcon />
            Full issue
            <Kbd>O</Kbd>
          </Button>
        </div>
      </div>

      <Continuation
        query={tasksQuery}
        label="tasks"
        loadedCount={tasksQuery.data?.length}
        compact
        className="border-b bg-muted/10 px-5 py-1.5"
      />

      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-5 py-5">
        <div className="flex flex-col gap-2">
          <div className="flex items-start gap-2">
            <PriorityIcon priority={item.issue.priority} className="mt-1 size-4 shrink-0" />
            <h2 className="text-base leading-snug font-semibold">{item.issue.title}</h2>
          </div>
          {item.issue.labels.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {item.issue.labels.map((label) => (
                <LabelChip key={label} label={label} />
              ))}
            </div>
          ) : null}
        </div>

        {item.kind === "question" && item.task ? (
          <QuestionWorkbench
            item={item}
            task={item.task}
            users={users}
            onResolved={onResolved}
          />
        ) : item.kind === "approval" && item.task ? (
          <ApprovalWorkbench item={item} task={item.task} onResolved={onResolved} />
        ) : item.kind === "review" ? (
          <ReviewWorkbench item={item} users={users} onResolved={onResolved} />
        ) : item.kind === "failed" && item.task ? (
          <FailedWorkbench
            item={item}
            task={item.task}
            onResolved={onResolved}
          />
        ) : null}

        <section className="flex flex-col gap-2 rounded-lg border bg-card/50 p-4">
          <h3 className="text-[0.6875rem] font-semibold tracking-wide text-muted-foreground uppercase">
            Issue context
          </h3>
          {issueQuery.isPending ? (
            <div className="space-y-2" aria-busy>
              <Skeleton className="h-3 w-full" />
              <Skeleton className="h-3 w-4/5" />
            </div>
          ) : fullIssue?.description.trim() ? (
            <Markdown className="text-xs">{fullIssue.description}</Markdown>
          ) : (
            <p className="text-xs text-muted-foreground">No description provided on this issue.</p>
          )}
        </section>
      </div>
    </div>
  )
}

function QuestionWorkbench({
  item,
  task,
  users,
  onResolved,
}: {
  item: PulseAttentionItem
  task: Task
  users: import("@bord/contracts").User[]
  onResolved: () => void
}) {
  const client = useQueryClient()
  const [answer, setAnswer] = React.useState("")
  const [busy, setBusy] = React.useState(false)
  const asker = task.lastActor ?? task.claim?.claimedBy ?? task.createdBy

  async function sendAnswer(text: string) {
    const trimmed = text.trim()
    if (!trimmed || busy) return
    setBusy(true)
    try {
      await api.tasks.unblock(task.id, { answer: trimmed })
      toast.success(`Unblocked ${item.issue.key}`)
      setAnswer("")
      void client.invalidateQueries({ queryKey: keys.pulseAll })
      void client.invalidateQueries({ queryKey: keys.tasks(item.issue.key) })
      void client.invalidateQueries({ queryKey: keys.timeline(item.issue.key) })
      void client.invalidateQueries({ queryKey: keys.issue(item.issue.key) })
      void client.invalidateQueries({ queryKey: keys.issuesAll })
      onResolved()
    } catch (error) {
      toast.error("Couldn't unblock task", { description: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-500/[0.07] p-4">
      <div className="flex items-start gap-2.5">
        <ActorAvatar actor={asker} size="default" />
        <div className="min-w-0 flex-1">
          <p className="text-xs text-muted-foreground">
            <ActorName actor={asker} fallback="Agent" className="text-foreground" /> blocked on a
            question {timeAgo(item.waitingSince)}
          </p>
          <p className="mt-1.5 text-sm leading-relaxed whitespace-pre-wrap font-medium text-amber-950 dark:text-amber-50">
            {task.blocked?.reason}
          </p>
        </div>
      </div>

      <div className="rounded-lg border border-border/70 bg-background/80 p-3">
        <p className="text-[0.6875rem] font-medium text-muted-foreground">Task instructions</p>
        <Markdown className="mt-1 text-xs">{task.text}</Markdown>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[0.6875rem] text-muted-foreground">Quick replies:</span>
        {QUICK_REPLIES.map((preset) => (
          <Button
            key={preset}
            type="button"
            variant="outline"
            size="xs"
            disabled={busy}
            onClick={() => setAnswer(preset)}
            className="h-auto py-1 text-[0.6875rem] font-normal"
          >
            {preset}
          </Button>
        ))}
      </div>

      <form
        className="rounded-lg border bg-background shadow-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20"
        onSubmit={(e) => {
          e.preventDefault()
          void sendAnswer(answer)
        }}
      >
        <MentionTextarea
          value={answer}
          onChange={setAnswer}
          users={users}
          onSubmit={() => void sendAnswer(answer)}
          label="Answer to unblock agent"
          placeholder="Answer clearly so the waiting agent resumes immediately… (@mention, #issue, /templates)"
          autoFocus
        />
        <div className="flex items-center justify-between border-t px-2.5 py-1.5">
          <span className="text-[0.6875rem] text-muted-foreground">
            Posts reply in task thread and releases task back to ready.
          </span>
          <Button type="submit" size="sm" disabled={!answer.trim() || busy}>
            {busy ? <Spinner className="size-3.5" /> : <ArrowBendUpLeftIcon />}
            Reply &amp; unblock
            <Kbd className="bg-primary-foreground/15 text-primary-foreground">⌘↵</Kbd>
          </Button>
        </div>
      </form>
    </div>
  )
}

function ApprovalWorkbench({
  item,
  task,
  onResolved,
}: {
  item: PulseAttentionItem
  task: Task
  onResolved: () => void
}) {
  const approve = useApproveTask()
  const cancel = useCancelTask()
  const [rejecting, setRejecting] = React.useState(false)
  const [reason, setReason] = React.useState("")
  const busy = approve.isPending || cancel.isPending

  const doApprove = React.useCallback(async () => {
    if (busy) return
    try {
      await approve.mutateAsync({
        task: task.id,
        issue: { id: item.issue.id, key: item.issue.key },
      })
      toast.success(`Approved task on ${item.issue.key}`)
      onResolved()
    } catch (error) {
      toast.error("Couldn't approve task", { description: errorMessage(error) })
    }
  }, [approve, busy, item.issue.id, item.issue.key, onResolved, task.id])

  const isAfterG = useAfterGPrefix()

  useShortcut("a", () => void doApprove(), {
    description: "Approve selected task",
    when: () => !rejecting && !isAfterG(),
  })

  async function doReject(event: React.FormEvent) {
    event.preventDefault()
    if (!reason.trim() || busy) return
    try {
      await cancel.mutateAsync({
        task: task.id,
        reason: reason.trim(),
        issue: { id: item.issue.id, key: item.issue.key },
      })
      toast.success(`Canceled task on ${item.issue.key}`)
      onResolved()
    } catch (error) {
      toast.error("Couldn't cancel task", { description: errorMessage(error) })
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-violet-500/40 bg-violet-500/[0.06] p-4">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <ActorAvatar actor={task.createdBy} size="sm" />
        <span>
          <ActorName actor={task.createdBy} fallback="Agent" className="text-foreground" /> proposed
          this task {timeAgo(task.createdAt)}
        </span>
      </div>

      <div className="rounded-lg border bg-background p-3.5">
        <Markdown className="text-xs">{task.text}</Markdown>
      </div>

      {task.needs.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          Waits for {task.needs.length} upstream task{task.needs.length === 1 ? "" : "s"}:{" "}
          <span className="font-mono">{task.needs.join(", ")}</span>
        </p>
      ) : null}

      {rejecting ? (
        <form onSubmit={doReject} className="flex flex-col gap-2 rounded-lg border bg-background p-3">
          <Label htmlFor="reject-reason" className="text-xs">
            Why shouldn&apos;t this task run?
          </Label>
          <Textarea
            id="reject-reason"
            autoFocus
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Explain what should change instead…"
            className="min-h-16 text-xs"
          />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setRejecting(false)}>
              Back
            </Button>
            <Button
              type="submit"
              variant="destructive"
              size="sm"
              disabled={!reason.trim() || busy}
              data-agent-confirm={`Cancels a held task on ${item.issue.key}`}
            >
              {cancel.isPending ? <Spinner className="size-3.5" /> : <XIcon />}
              Cancel task
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy}
            data-agent-confirm={`Approves a held task on ${item.issue.key}`}
            onClick={() => void doApprove()}
          >
            {approve.isPending ? <Spinner className="size-3.5" /> : <CheckIcon />}
            Approve &amp; release
            <Kbd className="bg-primary-foreground/15 text-primary-foreground">A</Kbd>
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setRejecting(true)}>
            <XIcon />
            Cancel with reason
          </Button>
        </div>
      )}
    </div>
  )
}

function ReviewWorkbench({
  item,
  users,
  onResolved,
}: {
  item: PulseAttentionItem
  users: import("@bord/contracts").User[]
  onResolved: () => void
}) {
  const client = useQueryClient()
  const [requestingChanges, setRequestingChanges] = React.useState(false)
  const [feedback, setFeedback] = React.useState("")
  const [createFollowUp, setCreateFollowUp] = React.useState(true)
  const [busy, setBusy] = React.useState(false)
  const [submissionKeys] = React.useState(() => new IdempotencyKeys())
  const stateUpdatedRef = React.useRef(false)
  const commentPostedRef = React.useRef(false)
  const followUpCreatedRef = React.useRef(false)
  const followUpId = React.useId()

  const invalidate = React.useCallback(() => {
    void client.invalidateQueries({ queryKey: keys.pulseAll })
    void client.invalidateQueries({ queryKey: keys.issue(item.issue.key) })
    void client.invalidateQueries({ queryKey: keys.issue(item.issue.id) })
    void client.invalidateQueries({ queryKey: keys.issuesAll })
    void client.invalidateQueries({ queryKey: keys.tasks(item.issue.key) })
    void client.invalidateQueries({ queryKey: keys.timeline(item.issue.key) })
  }, [client, item.issue.id, item.issue.key])

  const acceptAndDone = React.useCallback(async () => {
    if (busy) return
    setBusy(true)
    try {
      await api.issues.update(item.issue.id, { state: "done" })
      toast.success(`Marked ${item.issue.key} done`)
      invalidate()
      onResolved()
    } catch (error) {
      toast.error("Couldn't mark issue done", { description: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }, [busy, invalidate, item.issue.id, item.issue.key, onResolved])

  useShortcut("d", () => void acceptAndDone(), {
    description: "Accept review and mark done",
    when: () => !requestingChanges,
  })

  async function submitChanges(event: React.FormEvent) {
    event.preventDefault()
    const body = feedback.trim()
    if (!body || busy) return
    setBusy(true)
    const target = item.issue.key
    let commentAttempted = false
    let followUpAttempted = false
    try {
      if (!stateUpdatedRef.current) {
        await api.issues.update(item.issue.id, { state: "in_progress" })
        stateUpdatedRef.current = true
      }
      if (!commentPostedRef.current) {
        const input = { body }
        const idempotencyKey = submissionKeys.key("createComment", target, input)
        commentAttempted = true
        await api.comments.create(target, input, { idempotencyKey })
        commentPostedRef.current = true
        commentAttempted = false
        submissionKeys.reset("createComment", target)
      }
      if (createFollowUp && !followUpCreatedRef.current) {
        const input = { text: `Address review feedback:\n\n${body}`.slice(0, MAX_TASK_TEXT) }
        const idempotencyKey = submissionKeys.key("createTask", target, input)
        followUpAttempted = true
        await api.tasks.create(target, input, { idempotencyKey })
        followUpCreatedRef.current = true
        followUpAttempted = false
        submissionKeys.reset("createTask", target)
      }
      submissionKeys.clear()
      toast.success(
        createFollowUp
          ? `Sent ${item.issue.key} back with a follow-up task`
          : `Sent ${item.issue.key} back to In Progress`
      )
      invalidate()
      onResolved()
    } catch (error) {
      if (commentAttempted) submissionKeys.fail(error, "createComment", target)
      if (followUpAttempted) submissionKeys.fail(error, "createTask", target)
      toast.error("Couldn't send feedback", { description: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.05] p-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-emerald-900 dark:text-emerald-100">
          Human sign-off required — agents cannot move issues to Done.
        </p>
      </div>

      {item.completedTasks.length > 0 ? (
        <div className="flex flex-col gap-2">
          <p className="text-[0.6875rem] font-semibold tracking-wide text-muted-foreground uppercase">
            Completed task proof ({item.completedTasks.length})
          </p>
          {item.completedTasks.map((task) => (
            <div key={task.id} className="rounded-lg border bg-background p-3">
              <div className="flex items-center gap-2 text-xs">
                <CheckCircleIcon className="size-3.5 shrink-0 text-emerald-500" weight="fill" />
                <span className="truncate font-medium">{firstLine(task.text)}</span>
                <span className="ml-auto shrink-0 text-[0.6875rem] text-muted-foreground">
                  {timeAgo(task.updatedAt)}
                </span>
              </div>
              {task.result ? (
                <pre className="mt-2 overflow-x-auto rounded-md bg-muted/60 p-2 font-mono text-[0.6875rem] whitespace-pre-wrap text-foreground/90">
                  {task.result}
                </pre>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          No completed tasks recorded — inspect the issue timeline before signing off.
        </p>
      )}

      {requestingChanges ? (
        <form
          onSubmit={submitChanges}
          className="flex flex-col gap-2.5 rounded-lg border bg-background p-3"
        >
          <MentionTextarea
            value={feedback}
            onChange={setFeedback}
            users={users}
            label="Review feedback"
            placeholder="Describe what needs to be fixed or verified…"
            autoFocus
            className="min-h-20 rounded-md border"
          />
          <div className="flex items-center gap-2">
            <Checkbox
              id={followUpId}
              checked={createFollowUp}
              onCheckedChange={(checked) => setCreateFollowUp(checked === true)}
            />
            <Label htmlFor={followUpId} className="text-xs">
              Create a ready follow-up task for an agent to pick up
            </Label>
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                submissionKeys.clear()
                setRequestingChanges(false)
              }}
            >
              Back
            </Button>
            <Button type="submit" size="sm" disabled={!feedback.trim() || busy}>
              {busy ? <Spinner className="size-3.5" /> : null}
              Send back to In Progress
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            disabled={busy}
            onClick={() => void acceptAndDone()}
            data-agent-confirm={`Marks ${item.issue.key} as done`}
          >
            {busy ? <Spinner className="size-3.5" /> : <CheckIcon />}
            Accept &amp; mark done
            <Kbd className="bg-primary-foreground/15 text-primary-foreground">D</Kbd>
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => {
              submissionKeys.clear()
              setRequestingChanges(true)
            }}
          >
            Request changes
          </Button>
        </div>
      )}
    </div>
  )
}

function FailedWorkbench({
  item,
  task,
  onResolved,
}: {
  item: PulseAttentionItem
  task: Task
  onResolved: () => void
}) {
  const client = useQueryClient()
  const [guidance, setGuidance] = React.useState("")
  const [busy, setBusy] = React.useState<"retry" | "dismiss" | null>(null)

  const invalidate = React.useCallback(() => {
    void client.invalidateQueries({ queryKey: keys.pulseAll })
    void client.invalidateQueries({ queryKey: keys.tasks(item.issue.key) })
    void client.invalidateQueries({ queryKey: keys.timeline(item.issue.key) })
    void client.invalidateQueries({ queryKey: keys.issue(item.issue.key) })
    void client.invalidateQueries({ queryKey: keys.issue(item.issue.id) })
    void client.invalidateQueries({ queryKey: keys.issuesAll })
  }, [client, item.issue.id, item.issue.key])

  async function retryTask(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy("retry")
    try {
      await api.tasks.reopen(task.id, { guidance: guidance.trim() || undefined })
      toast.success(`Reopened task on ${item.issue.key}`)
      invalidate()
      onResolved()
    } catch (error) {
      toast.error("Couldn't re-queue task", { description: errorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  async function dismissTask() {
    if (busy) return
    setBusy("dismiss")
    try {
      const reason = (guidance.trim() || "Dismissed failed task").slice(0, 1000)
      await api.tasks.cancel(task.id, { reason })
      toast.success(`Dismissed failed task on ${item.issue.key}`)
      invalidate()
      onResolved()
    } catch (error) {
      toast.error("Couldn't dismiss task", { description: errorMessage(error) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-destructive/40 bg-destructive/[0.05] p-4">
      <div>
        <p className="text-[0.6875rem] font-semibold tracking-wide text-destructive uppercase">
          Failure reason
        </p>
        <p className="mt-1 text-sm whitespace-pre-wrap text-foreground">
          {task.reason ?? "No failure reason recorded."}
        </p>
      </div>
      <div className="rounded-lg border bg-background p-3">
        <p className="text-[0.6875rem] font-medium text-muted-foreground">Original instructions</p>
        <Markdown className="mt-1 text-xs">{task.text}</Markdown>
      </div>
      <form onSubmit={retryTask} className="flex flex-col gap-2">
        <Label htmlFor="retry-guidance" className="text-xs">
          Optional guidance for the next agent (or dismissal reason)
        </Label>
        <Textarea
          id="retry-guidance"
          value={guidance}
          maxLength={MAX_TASK_TEXT}
          onChange={(e) => setGuidance(e.target.value)}
          placeholder="Add a hint, workaround, or clarified requirement…"
          className="min-h-14 bg-background text-xs"
        />
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy !== null}
            onClick={() => void dismissTask()}
          >
            {busy === "dismiss" ? <Spinner className="size-3.5" /> : <XIcon />}
            Dismiss
          </Button>
          <Button type="submit" size="sm" disabled={busy !== null}>
            {busy === "retry" ? <Spinner className="size-3.5" /> : <ArrowClockwiseIcon />}
            Retry task
          </Button>
        </div>
      </form>
    </div>
  )
}

function FocusSkeleton() {
  return (
    <div className="flex flex-1 flex-col gap-4 p-5 md:flex-row" aria-busy aria-label="Loading focus cockpit">
      <div className="w-full space-y-3 md:w-80">
        <Skeleton className="h-20 w-full rounded-lg" />
        <Skeleton className="h-20 w-full rounded-lg" />
        <Skeleton className="h-20 w-full rounded-lg" />
      </div>
      <div className="flex-1 space-y-3">
        <Skeleton className="h-8 w-1/2" />
        <Skeleton className="h-44 w-full rounded-xl" />
      </div>
    </div>
  )
}
