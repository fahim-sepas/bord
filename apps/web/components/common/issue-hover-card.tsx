"use client"

import { ArrowUpRightIcon } from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { LabelChip } from "@/components/common/label-chip"
import { PriorityIcon } from "@/components/common/priority-icon"
import { StateIcon } from "@/components/common/state-icon"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card"
import { Progress } from "@/components/ui/progress"
import { Skeleton } from "@/components/ui/skeleton"
import { timeAgo } from "@/lib/format"
import { PRIORITY_LABEL, STATE_LABEL } from "@/lib/meta"
import { useIssue, usePrefetchIssue, useUserMap } from "@/lib/queries"

export function IssueHoverLink({
  issueKey,
  className,
  children,
}: {
  issueKey: string
  className?: string
  children: React.ReactNode
}) {
  const [opened, setOpened] = React.useState(false)
  const prefetch = usePrefetchIssue()

  return (
    <HoverCard
      delay={320}
      closeDelay={120}
      onOpenChange={(open) => {
        if (open) {
          setOpened(true)
          prefetch(issueKey, undefined, { now: true })
        }
      }}
    >
      <HoverCardTrigger
        render={
          <Link
            href={`/issues/${issueKey}`}
            onMouseEnter={() => prefetch(issueKey)}
            className={cn(
              "inline-flex items-baseline gap-1.5 rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/30",
              className
            )}
          />
        }
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent className="w-80 p-3">
        {opened ? <IssuePreviewBody issueKey={issueKey} /> : null}
      </HoverCardContent>
    </HoverCard>
  )
}

function IssuePreviewBody({ issueKey }: { issueKey: string }) {
  const query = useIssue(issueKey)
  const users = useUserMap()

  if (query.isPending) {
    return (
      <div className="space-y-2" aria-busy>
        <Skeleton className="h-3 w-20" />
        <Skeleton className="h-4 w-5/6" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    )
  }
  if (query.isError) {
    return <p className="text-xs text-muted-foreground">Couldn&apos;t preview {issueKey}.</p>
  }

  const issue = query.data
  const assignee = issue.assigneeUserId ? users.get(issue.assigneeUserId) : null
  const counts = issue.taskCounts
  const pct = counts && counts.total > 0 ? (counts.completed / counts.total) * 100 : 0

  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
        <StateIcon state={issue.state} className="size-3.5" />
        <span className="font-mono text-foreground">{issue.key}</span>
        <span>·</span>
        <span>{STATE_LABEL[issue.state]}</span>
        <span className="ml-auto inline-flex items-center gap-1">
          <PriorityIcon priority={issue.priority} className="size-3" />
          {PRIORITY_LABEL[issue.priority]}
        </span>
      </div>
      <p className="line-clamp-2 text-xs leading-snug font-semibold text-foreground">
        {issue.title}
      </p>
      {issue.description.trim() ? (
        <p className="line-clamp-2 text-[0.6875rem] text-muted-foreground">
          {issue.description.trim()}
        </p>
      ) : null}
      {counts && counts.total > 0 ? (
        <div className="flex items-center gap-2">
          <Progress
            value={pct}
            aria-label={`${counts.completed} of ${counts.total} tasks completed`}
            className="flex-1 gap-0"
            trackClassName="h-1.5"
            indicatorClassName={counts.blocked > 0 ? "bg-amber-500" : "bg-emerald-500"}
          />
          <span className="text-[0.6875rem] text-muted-foreground tabular-nums">
            {counts.completed}/{counts.total} tasks
          </span>
        </div>
      ) : null}
      {issue.labels.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {issue.labels.slice(0, 3).map((label) => (
            <LabelChip key={label} label={label} />
          ))}
        </div>
      ) : null}
      <div className="flex items-center justify-between border-t pt-2 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          {assignee ? (
            <>
              <UserAvatar user={assignee} size="xs" />
              <span>{assignee.displayName}</span>
            </>
          ) : (
            <span>Unassigned</span>
          )}
        </span>
        <span className="inline-flex items-center gap-1">
          Updated {timeAgo(issue.updatedAt)}
          <ArrowUpRightIcon className="size-3" aria-hidden />
        </span>
      </div>
    </div>
  )
}
