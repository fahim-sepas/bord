"use client"

import type { PulseAgentStatus } from "@bord/contracts"
import {
  CheckCircleIcon,
  CopyIcon,
  CrosshairIcon,
  LightningIcon,
  QueueIcon,
  RobotIcon,
  WarningCircleIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { IssueHoverLink } from "@/components/common/issue-hover-card"
import { LeaseMeter } from "@/components/common/lease-meter"
import { QueryError } from "@/components/common/not-available"
import { PriorityIcon } from "@/components/common/priority-icon"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Meter, MeterIndicator, MeterLabel, MeterTrack, MeterValue } from "@/components/ui/meter"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"
import { errorMessage } from "@/lib/api"
import { timeAgo } from "@/lib/format"
import { useProjects, usePulse } from "@/lib/queries"

function firstLine(text: string) {
  return text.split("\n")[0]?.trim() || text.trim()
}

export function AgentsView() {
  const [project, setProject] = React.useState("all")
  const { data: projects = [] } = useProjects()
  const pulse = usePulse(project === "all" ? undefined : project)

  const projectItems = React.useMemo(
    () => [
      { value: "all", label: "All projects" },
      ...projects.map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` })),
    ],
    [projects]
  )

  const summary = pulse.data?.summary
  const agents = pulse.data?.agents ?? []
  const readyQueue = pulse.data?.readyQueue ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5 md:px-6">
        <RobotIcon className="size-4 text-violet-500" weight="duotone" aria-hidden />
        <h1 className="text-sm font-semibold">Agent Fleet</h1>
        {summary ? (
          <Badge variant="secondary" className="tabular-nums">
            {summary.activeLeases} active lease{summary.activeLeases === 1 ? "" : "s"}
          </Badge>
        ) : null}
        <div className="ml-auto flex items-center gap-2">
          <Select
            items={projectItems}
            value={project}
            onValueChange={(val) => setProject(typeof val === "string" ? val : "all")}
          >
            <SelectTrigger size="sm" aria-label="Filter agent fleet by project" className="min-w-36">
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
          <Button variant="outline" size="sm" render={<Link href="/focus" />}>
            <CrosshairIcon />
            Focus Mode
          </Button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-4 py-5 md:px-6">
        {pulse.isPending ? (
          <div className="grid gap-4 md:grid-cols-4" aria-busy aria-label="Loading fleet">
            {["a", "b", "c", "d"].map((k) => (
              <Skeleton key={k} className="h-24 rounded-xl" />
            ))}
          </div>
        ) : pulse.isError ? (
          <QueryError error={pulse.error} what="Agent fleet" />
        ) : summary ? (
          <>
            <section aria-label="Fleet telemetry" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <TelemetryCard
                label="Active leases"
                value={summary.activeLeases}
                detail={`${agents.length} known agent${agents.length === 1 ? "" : "s"}`}
                tone={summary.activeLeases > 0 ? "text-emerald-600 dark:text-emerald-400" : undefined}
              />
              <TelemetryCard
                label="Waiting on humans"
                value={
                  summary.blockedQuestions +
                  summary.awaitingApproval +
                  summary.readyReview +
                  summary.failedTasks
                }
                detail={`${summary.blockedQuestions} questions · ${summary.awaitingApproval} approvals · ${summary.readyReview} reviews · ${summary.failedTasks} failed`}
                tone={
                  summary.failedTasks > 0
                    ? "text-destructive"
                    : summary.blockedQuestions + summary.awaitingApproval > 0
                      ? "text-amber-600 dark:text-amber-400"
                      : undefined
                }
              />
              <TelemetryCard
                label="Ready to claim"
                value={summary.readyTasks}
                detail={`${summary.waitingTasks} waiting on dependencies`}
              />
              <div className="flex flex-col justify-between rounded-xl border bg-card p-3.5">
                <Meter
                  value={summary.autonomyPercent}
                  min={0}
                  max={100}
                  className="gap-2"
                >
                  <div className="flex items-center justify-between">
                    <MeterLabel className="text-[0.6875rem] font-medium text-muted-foreground">
                      Fleet autonomy flow
                    </MeterLabel>
                    <MeterValue className="font-mono text-sm font-semibold text-foreground" />
                  </div>
                  <MeterTrack className="h-2">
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
                <p className="mt-2 text-[0.6875rem] text-muted-foreground">
                  {summary.completedTasks} completed · {summary.failedTasks} failed
                </p>
              </div>
            </section>

            <section className="flex flex-col gap-3">
              <div className="flex items-center justify-between">
                <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Agents ({agents.length})
                </h2>
                <Link
                  href="/settings/agent-keys"
                  className="text-xs text-muted-foreground hover:text-foreground hover:underline"
                >
                  Manage agent keys
                </Link>
              </div>

              {agents.length === 0 ? (
                <Empty className="border">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <RobotIcon />
                    </EmptyMedia>
                    <EmptyTitle>No agent activity yet</EmptyTitle>
                    <EmptyDescription>
                      Create an agent key and point Claude Code, Codex, or any MCP client at bord to
                      watch live leases and progress here.
                    </EmptyDescription>
                  </EmptyHeader>
                  <EmptyContent>
                    <Button variant="outline" size="sm" render={<Link href="/settings/agent-keys" />}>
                      Create agent key
                    </Button>
                  </EmptyContent>
                </Empty>
              ) : (
                <div className="grid gap-3 lg:grid-cols-2">
                  {agents.map((agent) => (
                    <AgentCard key={agent.actor.kind === "agent" ? agent.actor.boardActorId : agent.actor.displayName} agent={agent} />
                  ))}
                </div>
              )}
            </section>

            <section className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <QueueIcon className="size-4 text-muted-foreground" aria-hidden />
                <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                  Highest-leverage ready queue ({readyQueue.length})
                </h2>
              </div>

              {readyQueue.length === 0 ? (
                <p className="rounded-xl border border-dashed p-4 text-xs text-muted-foreground">
                  No unclaimed ready tasks right now. Break down open issues into tasks so agents
                  can claim them autonomously.
                </p>
              ) : (
                <ul className="divide-y divide-border/60 rounded-xl border bg-card">
                  {readyQueue.slice(0, 20).map(({ task, issue, downstreamCount }) => (
                    <li
                      key={task.id}
                      className="flex flex-wrap items-center gap-2.5 px-3.5 py-2.5 text-xs"
                    >
                      <PriorityIcon priority={issue.priority} className="size-3.5 shrink-0" />
                      <IssueHoverLink
                        issueKey={issue.key}
                        className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground"
                      >
                        {issue.key}
                      </IssueHoverLink>
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {firstLine(task.text)}
                      </span>
                      {downstreamCount > 0 ? (
                        <Badge variant="secondary" className="gap-1 text-[0.625rem]">
                          <LightningIcon className="size-2.5 text-amber-500" weight="fill" />
                          Unblocks {downstreamCount}
                        </Badge>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => {
                          const prompt = `Claim and complete bord task \`${task.id}\` on issue \`${issue.key}\` (${issue.title}):\n\n${task.text}\n\nUse claim_task, renew_task if needed, block_task_with_question if ambiguous, and complete_task with proof.`
                          void (async () => {
                            try {
                              if (!navigator.clipboard?.writeText) {
                                throw new Error("Clipboard is unavailable in this browser context")
                              }
                              await navigator.clipboard.writeText(prompt)
                              toast.success(`Copied prompt for task ${task.id}`)
                            } catch (error) {
                              toast.error("Couldn't copy task prompt", {
                                description: errorMessage(error),
                              })
                            }
                          })()
                        }}
                      >
                        <CopyIcon />
                        Copy task prompt
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </div>
  )
}

function TelemetryCard({
  label,
  value,
  detail,
  tone,
}: {
  label: string
  value: number
  detail: string
  tone?: string
}) {
  return (
    <div className="flex flex-col justify-between rounded-xl border bg-card p-3.5">
      <span className="text-[0.6875rem] font-medium text-muted-foreground">{label}</span>
      <span className={cn("mt-1 font-mono text-2xl font-semibold tabular-nums", tone)}>
        {value}
      </span>
      <span className="mt-1 truncate text-[0.6875rem] text-muted-foreground">{detail}</span>
    </div>
  )
}

function AgentCard({ agent }: { agent: PulseAgentStatus }) {
  const totalFinished = agent.completedCount + agent.failedCount
  const successRate =
    totalFinished === 0 ? 100 : Math.round((agent.completedCount / totalFinished) * 100)

  return (
    <article className="flex flex-col gap-3 rounded-xl border bg-card p-4">
      <div className="flex items-center gap-2.5">
        <ActorAvatar actor={agent.actor} size="default" />
        <div className="min-w-0 flex-1">
          <ActorName actor={agent.actor} className="truncate text-sm font-semibold" />
          <p className="text-[0.6875rem] text-muted-foreground">
            Last active {timeAgo(agent.lastActiveAt)}
          </p>
        </div>
        <Badge
          variant={agent.active.length > 0 ? "default" : "secondary"}
          className="gap-1.5 tabular-nums"
        >
          <span
            aria-hidden
            className={cn(
              "size-1.5 rounded-full",
              agent.active.length > 0 ? "bg-emerald-400 animate-pulse" : "bg-muted-foreground/50"
            )}
          />
          {agent.active.length > 0 ? `${agent.active.length} working` : "Idle"}
        </Badge>
      </div>

      {agent.active.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {agent.active.map(({ task, issue }) => (
            <li
              key={task.id}
              className="flex flex-col gap-1.5 rounded-lg border border-violet-500/25 bg-violet-500/[0.03] p-2.5 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <IssueHoverLink issueKey={issue.key} className="font-mono text-[0.6875rem]">
                  {issue.key} · {issue.title}
                </IssueHoverLink>
                {task.claim ? <LeaseMeter until={task.claim.until} /> : null}
              </div>
              <p className="line-clamp-2 text-xs text-muted-foreground">{firstLine(task.text)}</p>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-wrap items-center gap-4 border-t pt-2.5 text-[0.6875rem] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <CheckCircleIcon className="size-3.5 text-emerald-500" weight="fill" aria-hidden />
          <strong className="font-medium text-foreground tabular-nums">
            {agent.completedCount}
          </strong>{" "}
          done
        </span>
        {agent.blockedCount > 0 ? (
          <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
            <strong className="font-medium tabular-nums">{agent.blockedCount}</strong> blocked
          </span>
        ) : null}
        {agent.failedCount > 0 ? (
          <span className="inline-flex items-center gap-1 text-destructive">
            <WarningCircleIcon className="size-3.5" weight="fill" aria-hidden />
            <strong className="font-medium tabular-nums">{agent.failedCount}</strong> failed
          </span>
        ) : null}
        {totalFinished > 0 ? (
          <div className="ml-auto flex items-center gap-2">
            <span>Reliability</span>
            <Meter
              value={successRate}
              min={0}
              max={100}
              aria-label={`Completion reliability ${successRate}%`}
              className="w-16 gap-0"
            >
              <MeterTrack className="h-1.5">
                <MeterIndicator
                  className={successRate >= 80 ? "bg-emerald-500" : "bg-amber-500"}
                />
              </MeterTrack>
            </Meter>
            <span className="font-mono text-foreground tabular-nums">{successRate}%</span>
          </div>
        ) : null}
      </div>
    </article>
  )
}
