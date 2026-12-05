"use client"

import type { ActivityEntry, ActivityWho, ActorRef, IssueState, User } from "@bord/contracts"
import {
  ChatCircleIcon,
  ChatsCircleIcon,
  PencilSimpleIcon,
  PlusCircleIcon,
  PulseIcon,
  QuestionIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import * as React from "react"

import { ActorAvatar, ActorName } from "@/components/common/actor"
import { Markdown } from "@/components/common/markdown"
import { QueryError } from "@/components/common/not-available"
import { StateIcon } from "@/components/common/state-icon"
import { describeChange, TASK_ICON, TASK_TONE } from "@/components/issue/issue-timeline"
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { fullDateTime, timeAgo } from "@/lib/format"
import { type ActivityLive, useActivity, useProjects, useUserMap } from "@/lib/queries"

const DAY_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric" })
const DAY_YEAR_FORMAT = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" })

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function dayLabel(iso: string) {
  const date = new Date(iso)
  const day = startOfDay(date)
  const now = new Date()
  if (day === startOfDay(now)) return "Today"
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (day === startOfDay(yesterday)) return "Yesterday"
  return date.getFullYear() === new Date().getFullYear() ? DAY_FORMAT.format(date) : DAY_YEAR_FORMAT.format(date)
}

type DayGroup = { key: number; label: string; entries: ActivityEntry[] }

function groupByDay(entries: ActivityEntry[]): DayGroup[] {
  const groups: DayGroup[] = []
  for (const entry of entries) {
    const key = startOfDay(new Date(entry.at))
    const last = groups[groups.length - 1]
    if (last && last.key === key) last.entries.push(entry)
    else groups.push({ key, label: dayLabel(entry.at), entries: [entry] })
  }
  return groups
}

/** What each board task event reads as after the actor's name. */
const TASK_VERB: Record<string, string> = {
  "task.created": "created task",
  "task.assigned": "assigned task",
  "task.needs_changed": "changed what this task waits for:",
  "task.ready": "is ready to pick up:",
  "task.claimed": "claimed",
  "task.released": "released",
  "task.expired": "lost the lease on",
  "task.completed": "completed",
  "task.failed": "failed",
  "task.blocked": "asked a question on",
  "task.unblocked": "unblocked",
  "task.canceled": "canceled",
  "task.reopened": "reopened",
}

function actorOf(entry: ActivityEntry): ActorRef | null {
  return entry.kind === "message" ? entry.message.author : entry.actor
}

function EntryIcon({ entry }: { entry: ActivityEntry }) {
  const className = "size-3.5 shrink-0"
  switch (entry.kind) {
    case "issue_created":
      return <PlusCircleIcon className={cn(className, "text-muted-foreground")} />
    case "issue_updated": {
      const state = entry.changes.find((change) => change.field === "state")
      if (state) return <StateIcon state={state.to as IssueState} className={className} />
      if (entry.changes.some((change) => change.field === "needsInput" && change.to)) {
        return <QuestionIcon weight="fill" className={cn(className, "text-amber-500")} />
      }
      return <PencilSimpleIcon className={cn(className, "text-muted-foreground")} />
    }
    case "message":
      return entry.thread === "task" ? (
        <ChatsCircleIcon className={cn(className, "text-muted-foreground")} />
      ) : (
        <ChatCircleIcon className={cn(className, "text-muted-foreground")} />
      )
    case "task_event": {
      if (entry.event === "task.blocked") {
        return <QuestionIcon weight="fill" className={cn(className, "text-amber-500")} />
      }
      if (!entry.state) return <PlusCircleIcon className={cn(className, "text-muted-foreground")} />
      const Icon = TASK_ICON[entry.state]
      return <Icon weight="fill" className={cn(className, TASK_TONE[entry.state])} />
    }
  }
}

function Action({ entry, users }: { entry: ActivityEntry; users: Map<string, User> }) {
  switch (entry.kind) {
    case "issue_created":
      return <>created an issue</>
    case "issue_updated":
      if (entry.changes.length === 0) return <>updated the issue</>
      return (
        <>
          {entry.changes.map((change, index) => (
            <span key={change.field}>
              {index > 0 ? ", " : null}
              {describeChange(change, users)}
            </span>
          ))}
        </>
      )
    case "message":
      if (entry.thread === "task" && entry.task) {
        return (
          <>
            replied in task <TaskTitle title={entry.task.title} />
          </>
        )
      }
      return <>{entry.thread === "channel" ? "posted" : "commented"}</>
    case "task_event":
      return (
        <>
          {TASK_VERB[entry.event] ?? entry.event} <TaskTitle title={entry.task.title} />
        </>
      )
  }
}

function TaskTitle({ title }: { title: string }) {
  return <span className="font-medium text-foreground">“{title || "untitled task"}”</span>
}

function IssueLine({ entry }: { entry: ActivityEntry }) {
  const { issue, project } = entry
  if (!issue) {
    return project ? (
      <span className="font-mono text-[0.6875rem] text-muted-foreground">{project.key}</span>
    ) : null
  }
  const content = (
    <>
      <span className="shrink-0 font-mono text-[0.6875rem] text-muted-foreground">{issue.key}</span>
      <span className={cn("truncate", issue.title === null && "text-muted-foreground italic")}>
        {issue.title ?? "deleted issue"}
      </span>
    </>
  )
  if (issue.title === null) return <span className="flex min-w-0 items-baseline gap-2 text-xs">{content}</span>
  return (
    <Link
      href={`/issues/${issue.key}`}
      className="flex min-w-0 items-baseline gap-2 text-xs text-foreground/90 hover:underline focus-visible:underline focus-visible:outline-none"
    >
      {content}
    </Link>
  )
}

/** The text an entry carries below its line: a message, a task's result or question, a derived edit's reason. */
function EntryBody({ entry }: { entry: ActivityEntry }) {
  if (entry.kind === "message") {
    const agent = entry.message.author?.kind === "agent"
    return (
      <div
        className={cn(
          "mt-1.5 rounded-lg border bg-card px-3 py-2",
          agent && "border-violet-500/30 bg-violet-500/[0.03]"
        )}
      >
        <Markdown>{entry.message.body}</Markdown>
      </div>
    )
  }
  const text = entry.kind === "task_event" ? entry.detail : entry.kind === "issue_updated" ? entry.note : null
  if (!text) return null
  const question = entry.kind === "task_event" && entry.event === "task.blocked"
  return (
    <p
      className={cn(
        "mt-1 line-clamp-3 text-xs whitespace-pre-line text-muted-foreground",
        question && "text-amber-700 dark:text-amber-300",
        entry.kind === "task_event" && "border-l-2 pl-2",
        entry.kind === "task_event" && entry.state === "failed" && "border-destructive/50",
        entry.kind === "task_event" && entry.state === "completed" && "border-emerald-500/50",
        question && "border-amber-500/60"
      )}
    >
      {text}
    </p>
  )
}

function EntryRow({ entry, users, fresh }: { entry: ActivityEntry; users: Map<string, User>; fresh: boolean }) {
  const actor = actorOf(entry)
  const fallback = entry.kind === "message" ? entry.message.authorDisplay : "bord"
  return (
    <article
      className={cn(
        "flex items-start gap-2.5 border-b border-border/60 px-4 py-2.5 md:px-6",
        actor?.kind === "agent" && "bg-violet-500/[0.025]",
        fresh && "animate-in duration-500 fade-in slide-in-from-top-1"
      )}
    >
      <ActorAvatar actor={actor} size="sm" className="mt-0.5" />
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">
          <ActorName actor={actor} fallback={fallback} className="text-foreground" />{" "}
          <Action entry={entry} users={users} />
        </div>
        <IssueLine entry={entry} />
        <EntryBody entry={entry} />
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5 pt-0.5">
        <time
          dateTime={entry.at}
          title={fullDateTime(entry.at)}
          className="text-[0.6875rem] whitespace-nowrap text-muted-foreground"
          suppressHydrationWarning
        >
          {timeAgo(entry.at)}
        </time>
        <EntryIcon entry={entry} />
      </div>
    </article>
  )
}

const LIVE_COPY: Record<ActivityLive, { dot: string; text: string }> = {
  connecting: { dot: "bg-muted-foreground/50", text: "Connecting" },
  live: { dot: "bg-emerald-500", text: "Live" },
  offline: { dot: "bg-amber-500 animate-pulse", text: "Reconnecting" },
}

const WHO_VALUES: readonly ActivityWho[] = ["everyone", "agents", "people"]
const SKELETON_ROWS = ["one", "two", "three", "four", "five", "six"]

export function ActivityView() {
  const router = useRouter()
  const search = useSearchParams()
  const { data: projects = [], isPending: projectsPending } = useProjects()
  const users = useUserMap()

  // Filters live in the URL so a filtered feed can be linked.
  const projectParam = search.get("project")?.toUpperCase() ?? null
  const project = projectParam && projects.some((p) => p.key === projectParam) ? projectParam : null
  const whoParam = search.get("who") as ActivityWho | null
  const who: ActivityWho = whoParam && WHO_VALUES.includes(whoParam) ? whoParam : "everyone"
  const setParam = (name: string, value: string | null) => {
    const next = new URLSearchParams(search)
    if (value) next.set(name, value)
    else next.delete(name)
    const query = next.toString()
    router.replace(query ? `/activity?${query}` : "/activity", { scroll: false })
  }

  const channel = project ? (projects.find((p) => p.key === project)?.boardChannel ?? null) : "projects/"
  const filter = React.useMemo(() => ({ project, who }), [project, who])
  // A project in the URL is only known once projects load: wait rather than show every project first.
  const { query: activity, live: liveState, arrived } = useActivity(filter, channel, !(projectParam && projectsPending))
  const entries = activity.data?.items ?? []
  const arrivedShown = entries.filter((entry) => arrived.has(entry.id)).length

  const projectItems = [
    { value: "all", label: "All projects" },
    ...projects.map((p) => ({ value: p.key, label: `${p.key} · ${p.name}` })),
  ]
  const live = LIVE_COPY[liveState]

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2 md:px-6">
        <h1 className="text-sm font-semibold">Activity</h1>
        {activity.data ? (
          <span role="status" className="flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
            <span aria-hidden className={cn("size-1.5 rounded-full", live.dot)} />
            {live.text}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Select
            items={projectItems}
            value={project ?? "all"}
            onValueChange={(value) => setParam("project", typeof value === "string" && value !== "all" ? value : null)}
          >
            <SelectTrigger size="sm" aria-label="Project" className="min-w-36">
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
          <ToggleGroup
            value={[who]}
            onValueChange={(value) => setParam("who", value[0] && value[0] !== "everyone" ? String(value[0]) : null)}
            deselectable={false}
            size="sm"
            aria-label="Who"
          >
            <ToggleGroupItem value="everyone">Everyone</ToggleGroupItem>
            <ToggleGroupItem value="agents">Agents</ToggleGroupItem>
            <ToggleGroupItem value="people">People</ToggleGroupItem>
          </ToggleGroup>
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <p role="status" className="sr-only">
          {arrivedShown > 0 ? `${arrivedShown} new ${arrivedShown === 1 ? "entry" : "entries"}` : ""}
        </p>
        {activity.isPending ? (
          <div className="flex flex-col" aria-busy>
            {SKELETON_ROWS.map((row) => (
              <div key={row} className="flex items-center gap-2.5 border-b border-border/60 px-4 py-3 md:px-6">
                <Skeleton className="size-5 shrink-0 rounded-full" />
                <div className="flex-1 space-y-1.5">
                  <Skeleton className="h-3 w-1/3" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
                <Skeleton className="h-3 w-10" />
              </div>
            ))}
          </div>
        ) : activity.isError ? (
          <QueryError error={activity.error} what="Activity" className="m-6" />
        ) : entries.length === 0 ? (
          <Empty className="m-6 flex-1 border">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <PulseIcon />
              </EmptyMedia>
              <EmptyTitle>Nothing recent</EmptyTitle>
              <EmptyDescription>
                Nothing matches in the latest activity. Comments, edits, task claims and agent
                messages show up here as they happen; older history is on each issue’s page.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div>
            {groupByDay(entries).map((group) => (
              <section key={group.key}>
                <div className="sticky top-0 z-10 bg-muted/80 px-4 py-1.5 backdrop-blur md:px-6">
                  <h2 className="text-[0.6875rem] font-medium tracking-wide text-muted-foreground uppercase">
                    {group.label}
                  </h2>
                </div>
                {group.entries.map((entry) => (
                  <EntryRow
                    key={entry.id}
                    entry={entry}
                    users={users}
                    fresh={arrived.has(entry.id)}
                  />
                ))}
              </section>
            ))}
            <p className="px-4 py-4 text-center text-[0.6875rem] text-muted-foreground md:px-6">
              That’s the most recent activity. Older history is on each issue’s page.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
