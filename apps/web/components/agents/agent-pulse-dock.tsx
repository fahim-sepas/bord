"use client"

import {
  ArrowRightIcon,
  CrosshairIcon,
  RobotIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { LeaseMeter } from "@/components/common/lease-meter"
import { Button } from "@/components/ui/button"
import { Meter, MeterIndicator, MeterTrack } from "@/components/ui/meter"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { usePulse } from "@/lib/queries"

function firstLine(text: string) {
  return text.split("\n")[0]?.trim() || text.trim()
}

export function AgentPulseDock() {
  const [open, setOpen] = React.useState(false)
  const pulse = usePulse()
  const data = pulse.data
  const summary = data?.summary
  const attentionCount = data?.attention.length ?? 0
  const activeCount = summary?.activeLeases ?? 0
  const activeLeases = React.useMemo(
    () => (data?.agents ?? []).flatMap((a) => a.active),
    [data?.agents]
  )

  const pillLabel =
    activeCount > 0 && attentionCount > 0
      ? `${activeCount} active · ${attentionCount} waiting`
      : activeCount > 0
        ? `${activeCount} agent${activeCount === 1 ? "" : "s"} working`
        : attentionCount > 0
          ? `${attentionCount} waiting on you`
          : "Fleet idle"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            aria-label={`Agent fleet status: ${pillLabel}`}
            className={cn(
              "h-7 gap-1.5 rounded-full px-2.5 text-[0.6875rem] font-medium",
              attentionCount > 0 &&
                "border-amber-500/50 bg-amber-500/10 text-amber-800 hover:bg-amber-500/15 dark:text-amber-200"
            )}
          />
        }
      >
        <span
          aria-hidden
          className={cn(
            "size-1.5 rounded-full",
            attentionCount > 0
              ? "bg-amber-500 animate-pulse"
              : activeCount > 0
                ? "bg-emerald-500 animate-pulse"
                : "bg-muted-foreground/40"
          )}
        />
        <span className="hidden md:inline tabular-nums">{pillLabel}</span>
        <RobotIcon className="size-3.5 md:hidden" aria-hidden />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} className="w-80 p-3">
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-semibold">
              <RobotIcon className="size-3.5 text-violet-500" aria-hidden />
              Live Agent Pulse
            </span>
            {summary ? (
              <span className="font-mono text-[0.6875rem] text-muted-foreground tabular-nums">
                {summary.autonomyPercent}% flow
              </span>
            ) : null}
          </div>

          {summary ? (
            <Meter
              value={summary.autonomyPercent}
              min={0}
              max={100}
              aria-label={`Fleet flow ${summary.autonomyPercent}%`}
              className="gap-1"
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
          ) : null}

          {activeLeases.length > 0 ? (
            <div className="flex flex-col gap-1.5">
              <p className="text-[0.6875rem] font-medium text-muted-foreground">
                Active leases ({activeLeases.length})
              </p>
              <ul className="flex max-h-48 flex-col gap-1.5 overflow-y-auto">
                {activeLeases.slice(0, 6).map(({ task, issue }) => (
                  <li key={task.id}>
                    <Link
                      href={`/issues/${issue.key}`}
                      onClick={() => setOpen(false)}
                      className="flex flex-col gap-1 rounded-lg border bg-muted/30 p-2 transition-colors hover:bg-muted/60"
                    >
                      <div className="flex items-center gap-1.5">
                        <ActorAvatar actor={task.claim?.claimedBy ?? null} size="xs" />
                        <ActorName
                          actor={task.claim?.claimedBy ?? null}
                          className="truncate text-[0.6875rem]"
                        />
                        <span className="ml-auto font-mono text-[0.625rem] text-muted-foreground">
                          {issue.key}
                        </span>
                      </div>
                      <p className="line-clamp-1 text-[0.6875rem] text-muted-foreground">
                        {firstLine(task.text)}
                      </p>
                      {task.claim ? <LeaseMeter until={task.claim.until} renewedAt={task.updatedAt} /> : null}
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="rounded-lg border border-dashed px-2.5 py-2 text-[0.6875rem] text-muted-foreground">
              No agents hold an active task lease right now.
            </p>
          )}

          {summary ? (
            <div className="grid grid-cols-3 gap-1.5 text-center">
              <div className="rounded-md bg-muted/40 p-1.5">
                <div className="font-mono text-xs font-semibold tabular-nums">
                  {summary.blockedQuestions + summary.awaitingApproval}
                </div>
                <div className="text-[0.625rem] text-muted-foreground">Blocked</div>
              </div>
              <div className="rounded-md bg-muted/40 p-1.5">
                <div className="font-mono text-xs font-semibold tabular-nums">
                  {summary.readyReview}
                </div>
                <div className="text-[0.625rem] text-muted-foreground">In review</div>
              </div>
              <div className="rounded-md bg-muted/40 p-1.5">
                <div className="font-mono text-xs font-semibold tabular-nums">
                  {summary.readyTasks}
                </div>
                <div className="text-[0.625rem] text-muted-foreground">Ready</div>
              </div>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-2 border-t pt-2">
            <Button
              size="xs"
              render={<Link href="/focus" onClick={() => setOpen(false)} />}
              className="flex-1"
            >
              <CrosshairIcon />
              Focus Mode{attentionCount > 0 ? ` (${attentionCount})` : ""}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              render={<Link href="/agents" onClick={() => setOpen(false)} />}
            >
              Fleet
              <ArrowRightIcon />
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}
