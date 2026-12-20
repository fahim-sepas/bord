"use client"

import type { PendingApproval } from "@bord/contracts"
import {
  CheckCircleIcon,
  CheckIcon,
  HourglassMediumIcon,
  XIcon,
} from "@phosphor-icons/react"
import Link from "next/link"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Continuation } from "@/components/common/continuation"
import { Markdown } from "@/components/common/markdown"
import { QueryError } from "@/components/common/not-available"
import { ProjectMark } from "@/components/issue/pickers"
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
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import { fullDateTime, timeAgo } from "@/lib/format"
import { continuationOf, countWithMore } from "@/lib/pagination"
import {
  useApproveTask,
  useApprovals,
  useCancelTask,
  useProjects,
} from "@/lib/queries"

const SKELETON_ROWS = ["one", "two", "three", "four"]

function firstLine(text: string) {
  return text.split("\n")[0].trim() || text.trim()
}

type ApprovalGroup = {
  projectKey: string
  projectName: string
  items: PendingApproval[]
}

function groupByProject(
  items: PendingApproval[],
  names: Map<string, string>
): ApprovalGroup[] {
  const groups = new Map<string, ApprovalGroup>()
  for (const item of items) {
    const { projectKey } = item.issue
    const group = groups.get(projectKey)
    if (group) group.items.push(item)
    else {
      groups.set(projectKey, {
        projectKey,
        projectName: names.get(projectKey) ?? projectKey,
        items: [item],
      })
    }
  }
  return [...groups.values()]
}

function ApprovalsView() {
  const approvals = useApprovals()
  const approvalsPage = continuationOf(approvals)
  const projects = useProjects()
  const approve = useApproveTask()
  const cancel = useCancelTask()
  const [cancelTarget, setCancelTarget] =
    React.useState<PendingApproval | null>(null)

  const projectNames = React.useMemo(
    () =>
      new Map(
        (projects.data ?? []).map((project) => [project.key, project.name])
      ),
    [projects.data]
  )
  const items = React.useMemo(() => approvals.data ?? [], [approvals.data])
  const groups = React.useMemo(
    () => groupByProject(items, projectNames),
    [items, projectNames]
  )

  // Per-row pending state: one mutation object serves every row, so its
  // `variables`/`isPending` only describe the latest call. A row stays busy
  // until its request and the refetch that drops it both finish.
  const [approving, setApproving] = React.useState<ReadonlySet<string>>(
    new Set()
  )
  const [canceling, setCanceling] = React.useState<ReadonlySet<string>>(
    new Set()
  )

  async function track(
    setter: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>,
    id: string,
    work: () => Promise<unknown>
  ) {
    setter((set) => new Set(set).add(id))
    try {
      await work()
    } finally {
      setter((set) => {
        const next = new Set(set)
        next.delete(id)
        return next
      })
    }
  }

  async function handleApprove(item: PendingApproval) {
    if (approving.has(item.task.id)) return
    await track(setApproving, item.task.id, async () => {
      try {
        await approve.mutateAsync({
          task: item.task.id,
          issue: { id: item.issue.id, key: item.issue.key },
        })
        toast.success("Task approved")
      } catch (error) {
        toast.error("Couldn't approve the task", {
          description: errorMessage(error),
        })
      }
    })
  }

  async function handleCancel(item: PendingApproval, reason: string) {
    let ok = false
    await track(setCanceling, item.task.id, async () => {
      try {
        await cancel.mutateAsync({
          task: item.task.id,
          reason,
          issue: { id: item.issue.id, key: item.issue.key },
        })
        toast.success("Task canceled")
        ok = true
      } catch (error) {
        toast.error("Couldn't cancel the task", {
          description: errorMessage(error),
        })
      }
    })
    return ok
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b px-4 md:px-6">
        <h1 className="text-sm font-semibold">Awaiting approval</h1>
        {approvals.data ? (
          <Badge
            variant="secondary"
            title={
              approvalsPage.hasNextPage
                ? `${items.length}+ loaded; more approvals may exist`
                : undefined
            }
          >
            {countWithMore(items.length, approvalsPage.hasNextPage)}
            <span className="sr-only"> awaiting approval</span>
          </Badge>
        ) : null}
      </header>
      <p className="shrink-0 border-b px-4 py-2 text-xs text-muted-foreground md:px-6">
        Agent-created tasks in projects with an approval gate wait here for a
        person to approve or cancel them.
      </p>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {approvals.isPending ? (
          <div
            aria-busy
            aria-label="Loading approvals"
            className="flex flex-col"
          >
            {SKELETON_ROWS.map((row) => (
              <div
                key={row}
                className="flex items-start gap-2.5 border-b border-border/60 px-4 py-3 md:px-6"
              >
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3 w-1/4" />
                  <Skeleton className="h-3 w-2/3" />
                  <Skeleton className="h-3 w-1/3" />
                </div>
                <Skeleton className="h-6 w-28 rounded-md" />
              </div>
            ))}
          </div>
        ) : approvals.isError && !approvals.data ? (
          <QueryError
            error={approvals.error}
            what="Approvals"
            className="m-4 md:m-6"
          />
        ) : items.length === 0 && !approvalsPage.hasNextPage ? (
          <Empty className="m-4 flex-1 border md:m-6">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <CheckCircleIcon />
              </EmptyMedia>
              <EmptyTitle>Nothing awaiting approval</EmptyTitle>
              <EmptyDescription>
                When an agent creates a task in a project with an approval gate,
                it shows up here for a person to approve.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            {groups.map((group) => (
              <section
                key={group.projectKey}
                aria-labelledby={`approvals-${group.projectKey}`}
              >
                <h2
                  id={`approvals-${group.projectKey}`}
                  className="flex items-center gap-1.5 border-b bg-muted/40 px-4 py-1.5 text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase md:px-6"
                >
                  <ProjectMark projectKey={group.projectKey} />
                  <span className="truncate">{group.projectName}</span>
                  <span
                    className="font-normal tracking-normal normal-case tabular-nums"
                    title={
                      approvalsPage.hasNextPage
                        ? `${group.items.length}+ loaded in this project`
                        : undefined
                    }
                  >
                    {countWithMore(group.items.length, approvalsPage.hasNextPage)}
                  </span>
                </h2>
                <ul>
                  {group.items.map((item) => (
                    <ApprovalRow
                      key={item.task.id}
                      item={item}
                      approving={approving.has(item.task.id)}
                      canceling={canceling.has(item.task.id)}
                      onApprove={() => void handleApprove(item)}
                      onCancel={() => setCancelTarget(item)}
                    />
                  ))}
                </ul>
              </section>
            ))}
            <Continuation
              query={approvals}
              label="approvals"
              loadedCount={items.length}
              className="border-t px-4 py-2 md:px-6"
            />
          </>
        )}
      </div>

      {cancelTarget ? (
        <CancelApprovalDialog
          key={cancelTarget.task.id}
          item={cancelTarget}
          onClose={() => setCancelTarget(null)}
          onConfirm={(reason) => handleCancel(cancelTarget, reason)}
        />
      ) : null}
    </div>
  )
}

function ApprovalRow({
  item,
  approving,
  canceling,
  onApprove,
  onCancel,
}: {
  item: PendingApproval
  approving: boolean
  canceling: boolean
  onApprove: () => void
  onCancel: () => void
}) {
  const [expanded, setExpanded] = React.useState(false)
  const task = item.task
  const line = firstLine(task.text)
  const hasMore = task.text.trim() !== line
  const issueHref = `/issues/${item.issue.key}`
  const busy = approving || canceling

  return (
    <li className="flex flex-col gap-2 border-b border-border/60 px-4 py-3 last:border-b-0 md:px-6">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2 text-xs">
            <Link
              href={issueHref}
              className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground hover:text-foreground hover:underline"
            >
              {item.issue.key}
            </Link>
            <Link
              href={issueHref}
              className="truncate font-medium hover:underline"
            >
              {item.issue.title}
            </Link>
          </div>
          {expanded ? (
            <Markdown className="mt-1 text-xs text-muted-foreground">
              {task.text}
            </Markdown>
          ) : (
            <p className="mt-1 line-clamp-2 text-xs">{line}</p>
          )}
          {hasMore || expanded ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((open) => !open)}
              className="mt-0.5 rounded-sm text-[0.6875rem] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30"
            >
              {expanded ? "Hide instructions" : "Show instructions"}
            </button>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {approving ? <Spinner className="size-3.5" /> : null}
          <Button
            size="sm"
            disabled={busy}
            aria-label={`Approve task: ${line}`}
            data-agent-confirm={`Approves task: ${line}`}
            onClick={onApprove}
          >
            <CheckIcon aria-hidden />
            Approve
          </Button>
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            aria-label={`Cancel task: ${line}`}
            onClick={onCancel}
          >
            <XIcon aria-hidden />
            Cancel
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <ActorAvatar actor={task.createdBy} size="xs" />
          <ActorName actor={task.createdBy} fallback="Someone" />
          <span aria-hidden>·</span>
          <time dateTime={task.createdAt} title={fullDateTime(task.createdAt)}>
            {timeAgo(task.createdAt)}
          </time>
        </span>
        <span aria-hidden>·</span>
        <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-300">
          <HourglassMediumIcon className="size-3" aria-hidden />
          Waiting for approval
        </span>
      </div>
    </li>
  )
}

function CancelApprovalDialog({
  item,
  onClose,
  onConfirm,
}: {
  item: PendingApproval
  onClose: () => void
  onConfirm: (reason: string) => Promise<boolean>
}) {
  const id = React.useId()
  const [reason, setReason] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const disabled = pending || reason.trim().length === 0

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    if (disabled) return
    setPending(true)
    const closed = await onConfirm(reason.trim())
    setPending(false)
    if (closed) onClose()
  }

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !pending) onClose()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Cancel task</DialogTitle>
          <DialogDescription>
            “{firstLine(item.task.text)}” won&apos;t run. The reason stays on
            the task.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={id}>Reason</Label>
            <Textarea
              id={id}
              autoFocus
              value={reason}
              disabled={pending}
              maxLength={1000}
              placeholder="Why shouldn't this task run?"
              onChange={(event) => setReason(event.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={onClose}
            >
              Keep task
            </Button>
            <Button
              type="submit"
              size="sm"
              variant="destructive"
              disabled={disabled}
              data-agent-confirm="Cancels the task"
            >
              {pending ? <Spinner className="size-3.5" /> : null}
              Cancel task
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

export { ApprovalsView }
