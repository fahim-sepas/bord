"use client"

import type { FieldChange, IssueState, Priority, TimelineEntry, User } from "@bord/contracts"
import {
  CheckCircleIcon,
  CircleDashedIcon,
  HandGrabbingIcon,
  PencilSimpleIcon,
  PlusCircleIcon,
  QuestionIcon,
  XCircleIcon,
} from "@phosphor-icons/react"
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from "@ui-sdk/react/timeline"
import { cn } from "cn"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Markdown } from "@/components/common/markdown"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import { fullDateTime, shortDate, timeAgo } from "@/lib/format"
import { PRIORITY_LABEL, STATE_LABEL, TASK_STATE_LABEL } from "@/lib/meta"

function Time({ at }: { at: string }) {
  return (
    <TimelineTime
      render={<time dateTime={at} title={fullDateTime(at)} />}
      className="shrink-0 text-[0.6875rem] text-muted-foreground"
    >
      {timeAgo(at)}
    </TimelineTime>
  )
}

export function describeChange(change: FieldChange, users: Map<string, User>): React.ReactNode {
  const { field, from, to } = change
  switch (field) {
    case "state":
      return (
        <>
          moved from <StateChip state={from as IssueState} /> to <StateChip state={to as IssueState} />
        </>
      )
    case "priority":
      return (
        <>
          set priority to{" "}
          <span className="inline-flex items-center gap-1 font-medium text-foreground">
            <PriorityIcon priority={to as Priority} className="size-3" />
            {PRIORITY_LABEL[to as Priority] ?? String(to)}
          </span>
        </>
      )
    case "assigneeUserId":
      return to ? (
        <>
          assigned <strong className="font-medium text-foreground">{users.get(String(to))?.displayName ?? "someone"}</strong>
        </>
      ) : (
        "removed the assignee"
      )
    case "title":
      return (
        <>
          renamed to <strong className="font-medium text-foreground">“{String(to)}”</strong>
        </>
      )
    case "description":
      return "edited the description"
    case "labels": {
      const before = new Set((from as string[] | null) ?? [])
      const after = new Set((to as string[] | null) ?? [])
      const added = [...after].filter((l) => !before.has(l))
      const removed = [...before].filter((l) => !after.has(l))
      return [
        added.length ? `added ${added.join(", ")}` : null,
        removed.length ? `removed ${removed.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join(" and ") || "changed labels"
    }
    case "dueDate":
      return to ? `set the due date to ${shortDate(String(to))}` : "removed the due date"
    case "estimate":
      return to ? `estimated ${String(to)} points` : "removed the estimate"
    case "needsInput":
      return to ? (
        <strong className="font-medium text-amber-600 dark:text-amber-400">flagged needs input</strong>
      ) : (
        "cleared needs input"
      )
    case "archivedAt":
      return to ? "archived the issue" : "restored the issue"
    default:
      return `changed ${field}`
  }
}

export function StateChip({ state }: { state: IssueState }) {
  return (
    <span className="inline-flex items-center gap-1 font-medium text-foreground">
      <StateIcon state={state} className="size-3" />
      {STATE_LABEL[state] ?? String(state)}
    </span>
  )
}

export const TASK_ICON = {
  waiting: CircleDashedIcon,
  ready: PlusCircleIcon,
  claimed: HandGrabbingIcon,
  blocked: QuestionIcon,
  completed: CheckCircleIcon,
  failed: XCircleIcon,
  canceled: XCircleIcon,
} as const

export const TASK_TONE = {
  waiting: "text-muted-foreground",
  ready: "text-sky-500",
  claimed: "text-amber-500",
  blocked: "text-amber-500",
  completed: "text-emerald-500",
  failed: "text-destructive",
  canceled: "text-muted-foreground",
} as const

/**
 * The issue's one audit trail: comments, field edits and task events from its
 * board thread, oldest first. Comments are cards; everything else is a line.
 */
export function IssueTimeline({ entries, users }: { entries: TimelineEntry[]; users: Map<string, User> }) {
  return (
    <Timeline aria-label="Activity" className="flex flex-col">
      {entries.map((entry, index) => {
        const last = index === entries.length - 1
        const connector = !last ? (
          <TimelineConnector className="absolute top-6 bottom-0 left-[11px] w-px bg-border" />
        ) : null

        if (entry.kind === "comment") {
          const { comment } = entry
          return (
            <TimelineItem
              key={entry.id}
              value={entry.id}
              className="relative flex gap-3 pb-5 outline-none focus-visible:[&>div]:ring-2 focus-visible:[&>div]:ring-ring/30"
            >
              <TimelineMarker className="relative z-10">
                <ActorAvatar actor={comment.author} size="default" />
              </TimelineMarker>
              {connector}
              <div
                className={cn(
                  "min-w-0 flex-1 rounded-lg border bg-card",
                  comment.author?.kind === "agent" && "border-violet-500/30 bg-violet-500/[0.03]"
                )}
              >
                <div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
                  <TimelineTitle className="min-w-0 truncate">
                    {comment.author ? (
                      <ActorName actor={comment.author} />
                    ) : (
                      <span className="font-medium">{comment.authorDisplay}</span>
                    )}
                    <span className="sr-only"> commented</span>
                  </TimelineTitle>
                  <Time at={entry.at} />
                  {comment.editedAt ? (
                    <span className="text-[0.6875rem] text-muted-foreground">(edited)</span>
                  ) : null}
                </div>
                <TimelineDescription className="px-3 py-2.5">
                  <Markdown>{comment.body}</Markdown>
                </TimelineDescription>
              </div>
            </TimelineItem>
          )
        }

        let icon: React.ReactNode
        let text: React.ReactNode
        if (entry.kind === "issue_created") {
          icon = <PlusCircleIcon className="size-3.5 text-muted-foreground" />
          text = "created the issue"
        } else if (entry.kind === "issue_updated") {
          const stateChange = entry.changes.find((c) => c.field === "state")
          icon = stateChange ? (
            <StateIcon state={stateChange.to as IssueState} />
          ) : (
            <PencilSimpleIcon className="size-3.5 text-muted-foreground" />
          )
          text = (
            <>
              {entry.changes.map((change, i) => (
                <span key={change.field}>
                  {i > 0 ? ", " : null}
                  {describeChange(change, users)}
                </span>
              ))}
              {entry.note ? <span className="text-muted-foreground"> · {entry.note}</span> : null}
            </>
          )
        } else {
          const Icon = TASK_ICON[entry.state]
          icon = <Icon weight="fill" className={cn("size-3.5", TASK_TONE[entry.state])} />
          text = (
            <>
              <span className="text-foreground/80">task {TASK_STATE_LABEL[entry.state].toLowerCase()}</span>
              {entry.text ? <span className="text-muted-foreground"> · {entry.text}</span> : null}
            </>
          )
        }

        return (
          <TimelineItem
            key={entry.id}
            value={entry.id}
            className="relative flex items-start gap-3 pb-4 text-xs outline-none focus-visible:[&>div]:underline"
          >
            <TimelineMarker className="relative z-10 flex size-6 shrink-0 items-center justify-center rounded-full bg-background ring-4 ring-background">
              {icon}
            </TimelineMarker>
            {connector}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-1 text-muted-foreground">
              <TimelineTitle className="inline-flex items-center gap-1.5">
                <ActorAvatar actor={entry.actor} size="xs" />
                <ActorName actor={entry.actor} fallback="bord" className="text-foreground" />
              </TimelineTitle>
              <TimelineDescription className="min-w-0">{text}</TimelineDescription>
              <span aria-hidden>·</span>
              <Time at={entry.at} />
            </div>
          </TimelineItem>
        )
      })}
    </Timeline>
  )
}
