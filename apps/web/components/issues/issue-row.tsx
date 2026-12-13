"use client"

import type { Issue, IssueState, Priority, User } from "@bord/contracts"
import {
  ArchiveIcon,
  CalendarBlankIcon,
  CopyIcon,
  LinkSimpleIcon,
  QuestionIcon,
  SealQuestionIcon,
  SidebarSimpleIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"

import { LabelChip } from "@/components/common/label-chip"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import { AssigneePicker, PriorityPicker, StatePicker } from "@/components/issue/pickers"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Progress } from "@/components/ui/progress"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { toast } from "@/components/ui/toast"
import { buildAgentBrief } from "@/lib/agent-brief"
import { errorMessage } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { fullDateTime, isOverdue, shortAgo, shortDate } from "@/lib/format"
import {
  isClosedState,
  ISSUE_STATES,
  PRIORITIES,
  PRIORITY_LABEL,
  STATE_LABEL,
} from "@/lib/meta"
import { useArchiveIssue, usePrefetchIssue, useUpdateIssue } from "@/lib/queries"

export function NeedsInputBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 text-[0.625rem] font-semibold text-amber-700 dark:text-amber-300",
        className
      )}
    >
      <QuestionIcon weight="bold" className="size-3" aria-hidden />
      Needs input
    </span>
  )
}

export function AwaitingApprovalBadge({
  count,
  className,
}: {
  count: number
  className?: string
}) {
  if (count <= 0) return null
  return (
    <span
      title={`${count} task${count === 1 ? "" : "s"} awaiting approval`}
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-amber-500/15 px-1.5 text-[0.625rem] font-semibold text-amber-700 dark:text-amber-300",
        className
      )}
    >
      <SealQuestionIcon weight="bold" className="size-3" aria-hidden />
      {count} to approve
    </span>
  )
}

export function EstimateChip({ estimate }: { estimate: number }) {
  return (
    <span
      title={`${estimate} point${estimate === 1 ? "" : "s"}`}
      className="inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-md border border-border px-1 font-mono text-[0.625rem] text-muted-foreground"
    >
      {estimate}
      <span className="sr-only"> points</span>
    </span>
  )
}

export function DueChip({ issue }: { issue: Issue }) {
  if (!issue.dueDate) return null
  const overdue = isOverdue(issue.dueDate) && !isClosedState(issue.state)
  return (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-border px-1.5 text-[0.625rem] text-muted-foreground",
        overdue && "border-destructive/40 text-destructive"
      )}
      title={overdue ? `Overdue: due ${issue.dueDate}` : `Due ${issue.dueDate}`}
    >
      <CalendarBlankIcon className="size-3" aria-hidden />
      {shortDate(issue.dueDate)}
    </span>
  )
}

/**
 * Compact task progress: a small bar and `completed/total`, nothing when the
 * issue has no tasks (or board was unavailable). Blocked tasks tint it amber.
 */
export function TaskProgress({
  counts,
  className,
}: {
  counts: Issue["taskCounts"]
  className?: string
}) {
  if (!counts || counts.total === 0) return null
  const blocked = counts.blocked > 0
  const pct = (counts.completed / counts.total) * 100
  const label = `${counts.completed} of ${counts.total} tasks completed${blocked ? `, ${counts.blocked} blocked` : ""}`
  return (
    <div
      className={cn("inline-flex shrink-0 items-center gap-1.5", className)}
      title={label}
    >
      <Progress
        value={pct}
        aria-label={label}
        className="w-8 flex-nowrap gap-0"
        trackClassName="h-1"
        indicatorClassName={blocked ? "bg-amber-500" : undefined}
      />
      <span
        aria-hidden
        className={cn(
          "text-[0.6875rem] tabular-nums text-muted-foreground",
          blocked && "font-medium text-amber-700 dark:text-amber-300"
        )}
      >
        {counts.completed}/{counts.total}
      </span>
    </div>
  )
}

export function useIssueEditor() {
  const update = useUpdateIssue()
  return (issue: Issue, patch: Parameters<typeof update.mutate>[0]["patch"]) =>
    update.mutate(
      { issue, patch },
      { onError: (error) => toast.error(`Couldn't update ${issue.key}`, { description: errorMessage(error) }) }
    )
}

/**
 * One dense list row. The whole row links to the issue (a stretched link), and
 * the state, priority and assignee controls sit above that link.
 */
export function IssueRow({
  issue,
  users,
  selected = false,
  anySelected = false,
  onToggleSelect,
  onPeek,
}: {
  issue: Issue
  users: User[]
  selected?: boolean
  anySelected?: boolean
  onToggleSelect?: (issueId: string) => void
  onPeek?: (issueKey: string) => void
}) {
  const edit = useIssueEditor()
  const archive = useArchiveIssue()
  const prefetch = usePrefetchIssue()
  const assignee = users.find((u) => u.id === issue.assigneeUserId) ?? null
  const extraLabels = issue.labels.length - 2

  const copy = (text: string, success: string) => {
    void copyText(text).then((copied) => {
      if (copied) toast.success(success)
      else toast.error("Couldn't copy to the clipboard")
    })
  }

  return (
    <ContextMenu>
      <ContextMenuTrigger
        render={
          <li
            data-issue-row={issue.key}
            data-issue-id={issue.id}
            data-selected={selected ? "" : undefined}
            onMouseEnter={() => prefetch(issue.key, issue)}
            onFocus={() => prefetch(issue.key, issue, { now: true })}
            className={cn(
              "group/row relative flex h-9 items-center gap-1 border-b border-border/60 pr-3 pl-2 text-xs hover:bg-muted/50 focus-within:bg-muted/50 md:pl-4",
              selected && "bg-accent/55"
            )}
          />
        }
      >
        {onToggleSelect ? (
          <div
            className={cn(
              "relative z-10 flex items-center transition-opacity",
              selected || anySelected
                ? "opacity-100"
                : "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100"
            )}
          >
            <Checkbox
              checked={selected}
              aria-label={`Select ${issue.key}`}
              onCheckedChange={() => onToggleSelect(issue.id)}
            />
          </div>
        ) : null}
        <div className="relative z-10 flex items-center">
          <PriorityPicker
            look="ghost"
            showLabel={false}
            value={issue.priority}
            onChange={(priority) => edit(issue, { priority })}
            className="w-6 justify-center px-0"
          />
        </div>
        <span className="hidden w-16 shrink-0 font-mono text-[0.6875rem] text-muted-foreground sm:block">
          {issue.key}
        </span>
        <div className="relative z-10 flex items-center">
          <StatePicker
            look="ghost"
            showLabel={false}
            value={issue.state}
            onChange={(state) => edit(issue, { state })}
            className="w-6 justify-center px-0"
          />
        </div>
        <Link
          href={`/issues/${issue.key}`}
          className="min-w-0 flex-1 truncate pl-1 font-medium outline-none after:absolute after:inset-0 focus-visible:underline"
          data-issue-link
          data-issue-key={issue.key}
          data-issue-id={issue.id}
        >
          <span className="sr-only sm:hidden">{issue.key} </span>
          {issue.title}
        </Link>
        {onPeek ? (
          <div className="relative z-10 hidden items-center opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-within/row:opacity-100 sm:flex">
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Peek ${issue.key}`}
              title="Quick peek (Space)"
              onClick={() => onPeek(issue.key)}
            >
              <SidebarSimpleIcon />
            </Button>
          </div>
        ) : null}
        {issue.needsInput ? <NeedsInputBadge className="relative z-0" /> : null}
        {issue.taskCounts?.awaitingApproval ? (
          <AwaitingApprovalBadge
            count={issue.taskCounts.awaitingApproval}
            className="relative z-0"
          />
        ) : null}
        <div className="hidden shrink-0 items-center gap-1 md:flex">
          {issue.labels.slice(0, 2).map((label) => (
            <LabelChip key={label} label={label} />
          ))}
          {extraLabels > 0 ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span
                    tabIndex={0}
                    className="relative z-10 inline-flex h-5 items-center rounded-full border border-border px-1.5 text-[0.625rem] text-muted-foreground"
                  />
                }
              >
                +{extraLabels}
              </TooltipTrigger>
              <TooltipContent>{issue.labels.slice(2).join(", ")}</TooltipContent>
            </Tooltip>
          ) : null}
        </div>
        <div className="hidden shrink-0 items-center gap-1 sm:flex">
          {issue.estimate ? <EstimateChip estimate={issue.estimate} /> : null}
          <TaskProgress counts={issue.taskCounts} />
          <DueChip issue={issue} />
        </div>
        <span
          className="hidden w-10 shrink-0 text-right text-[0.6875rem] text-muted-foreground tabular-nums lg:block"
          title={`Updated ${fullDateTime(issue.updatedAt)}`}
        >
          {shortAgo(issue.updatedAt)}
        </span>
        <div className="relative z-10 flex items-center">
          <AssigneePicker
            look="ghost"
            showLabel={false}
            value={issue.assigneeUserId}
            users={users}
            onChange={(assigneeUserId) => edit(issue, { assigneeUserId })}
            className="w-7 justify-center px-0"
          />
        </div>
        {assignee ? <span className="sr-only">Assigned to {assignee.displayName}</span> : null}
      </ContextMenuTrigger>

      <ContextMenuContent className="w-52">
        {onPeek ? (
          <ContextMenuItem onSelect={() => onPeek(issue.key)}>
            <SidebarSimpleIcon />
            Peek issue
          </ContextMenuItem>
        ) : null}
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <StateIcon state={issue.state} />
            Set state
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-44">
            {ISSUE_STATES.map((state: IssueState) => (
              <ContextMenuItem key={state} onSelect={() => edit(issue, { state })}>
                <StateIcon state={state} />
                {STATE_LABEL[state]}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <PriorityIcon priority={issue.priority} />
            Set priority
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-44">
            {PRIORITIES.map((priority: Priority) => (
              <ContextMenuItem key={priority} onSelect={() => edit(issue, { priority })}>
                <PriorityIcon priority={priority} />
                {PRIORITY_LABEL[priority]}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() =>
            copy(buildAgentBrief(issue), `Copied agent brief for ${issue.key}`)
          }
        >
          <CopyIcon />
          Copy agent brief
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() =>
            copy(`${window.location.origin}/issues/${issue.key}`, "Link copied")
          }
        >
          <LinkSimpleIcon />
          Copy link
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          onSelect={() =>
            archive.mutate(
              { issue, archived: !issue.archivedAt },
              {
                onSuccess: () =>
                  toast.success(issue.archivedAt ? "Issue restored" : "Issue archived"),
                onError: (e) => toast.error(errorMessage(e)),
              }
            )
          }
        >
          <ArchiveIcon />
          {issue.archivedAt ? "Restore issue" : "Archive issue"}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

