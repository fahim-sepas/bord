import {
  type ActorRef,
  issueKey,
  type IssueState,
  type ParsedQuery,
  type Priority,
  type Pulse,
  type PulseAgentStatus,
  type PulseAttentionItem,
  type PulseAttentionKind,
  type PulseIssueSummary,
  type PulseReadyTask,
  type PulseSummary,
  type PulseSummaryResponse,
  type Task,
} from "@bord/contracts"
import { type Db, issues, projects } from "@bord/db"
import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { findProject } from "./projects.ts"
import { listTasksForIssues } from "./tasks.ts"

type Deps = { db: Db }

const KIND_ORDER: Record<PulseAttentionKind, number> = {
  question: 0,
  approval: 1,
  review: 2,
  failed: 3,
}

const PRIORITY_ORDER: Record<Priority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
}

/** Transitive count of open downstream tasks waiting on each task via `needs`. */
export function computeDownstreamCounts(tasks: Task[], origins = tasks): Map<string, number> {
  const dependents = new Map<string, string[]>()
  const openIds = new Set<string>()
  for (const task of tasks) {
    if (task.state === "completed" || task.state === "canceled" || task.state === "failed") continue
    openIds.add(task.id)
    for (const dep of task.needs) {
      const list = dependents.get(dep) ?? []
      list.push(task.id)
      dependents.set(dep, list)
    }
  }

  const counts = new Map<string, number>()
  for (const task of origins) {
    const visited = new Set<string>()
    const stack = [...(dependents.get(task.id) ?? [])]
    while (stack.length > 0) {
      const next = stack.pop()!
      if (visited.has(next) || next === task.id || !openIds.has(next)) continue
      visited.add(next)
      for (const child of dependents.get(next) ?? []) stack.push(child)
    }
    counts.set(task.id, visited.size)
  }
  return counts
}

function actorKey(actor: ActorRef): string {
  if (actor.kind === "agent") return actor.boardActorId
  if (actor.kind === "user") return actor.boardActorId
  return "system"
}

type PulseCounts = Omit<PulseSummary, "autonomyPercent">

/** Shared by full Pulse and its summary so both report the same autonomy. */
export function pulseAutonomyPercent(
  counts: Pick<
    PulseSummary,
    | "activeLeases"
    | "completedTasks"
    | "readyTasks"
    | "blockedQuestions"
    | "awaitingApproval"
    | "failedTasks"
  >
): number {
  const flowing = counts.activeLeases + counts.completedTasks + counts.readyTasks
  const stalled = counts.blockedQuestions + counts.awaitingApproval + counts.failedTasks
  const totalSignal = flowing + stalled
  return totalSignal === 0 ? 100 : Math.round((flowing / totalSignal) * 100)
}

type SummaryRow = PulseCounts & { generatedAt: Date | string }

/**
 * Compact pulse totals from `bord.issue_task_counts`. Lease expiry is checked
 * against the database clock using the partial claim-until index, so elapsed
 * claims count as ready without waiting for a worker sweep.
 */
export async function getPulseSummary(
  deps: Deps,
  actor: Actor,
  query: ParsedQuery<"getPulseSummary">
): Promise<PulseSummaryResponse> {
  let projectId: string | null = null
  if (query.project) {
    projectId = (await findProject(deps.db, actor, query.project)).id
  } else if (actor.kind === "agent" && actor.projectScope) {
    projectId = actor.projectScope
  }

  const rows = await deps.db.execute<SummaryRow>(sql`
    with active_issues as (
      select
        i.id,
        i.state,
        c.ready,
        c.claimed,
        c.waiting,
        c.failed,
        c.blocked,
        c.approvals,
        c.completed
      from bord.projects p
      join bord.issues i on i.project_id = p.id
      left join bord.issue_task_counts c on c.issue_id = i.id
      where p.archived_at is null
        and i.archived_at is null
        ${projectId ? sql`and p.id = ${projectId}::uuid` : sql``}
    ),
    expired as (
      select t.issue_id, count(*)::int as count
      from bord.tasks t
      join active_issues a on a.id = t.issue_id
      where t.state = 'claimed'
        and t.claim_until <= statement_timestamp()
        and a.state not in ('done', 'canceled')
      group by t.issue_id
    )
    select
      statement_timestamp() as "generatedAt",
      coalesce(sum(case when a.state not in ('done', 'canceled')
        then greatest(coalesce(a.claimed, 0) - coalesce(e.count, 0), 0) else 0 end), 0)::int as "activeLeases",
      coalesce(sum(case when a.state not in ('done', 'canceled')
        then greatest(coalesce(a.blocked, 0) - coalesce(a.approvals, 0), 0) else 0 end), 0)::int as "blockedQuestions",
      coalesce(sum(case when a.state not in ('done', 'canceled')
        then coalesce(a.approvals, 0) else 0 end), 0)::int as "awaitingApproval",
      count(*) filter (where a.state = 'in_review')::int as "readyReview",
      coalesce(sum(case when a.state not in ('done', 'canceled')
        then coalesce(a.failed, 0) else 0 end), 0)::int as "failedTasks",
      coalesce(sum(case when a.state not in ('done', 'canceled')
        then coalesce(a.ready, 0) + coalesce(e.count, 0) else 0 end), 0)::int as "readyTasks",
      coalesce(sum(case when a.state not in ('done', 'canceled')
        then coalesce(a.waiting, 0) else 0 end), 0)::int as "waitingTasks",
      coalesce(sum(coalesce(a.completed, 0)), 0)::int as "completedTasks"
    from active_issues a
    left join expired e on e.issue_id = a.id
  `)
  const row = rows[0]!
  const counts: PulseCounts = {
    activeLeases: Number(row.activeLeases),
    blockedQuestions: Number(row.blockedQuestions),
    awaitingApproval: Number(row.awaitingApproval),
    readyReview: Number(row.readyReview),
    failedTasks: Number(row.failedTasks),
    readyTasks: Number(row.readyTasks),
    waitingTasks: Number(row.waitingTasks),
    completedTasks: Number(row.completedTasks),
  }
  const generatedAt =
    row.generatedAt instanceof Date ? row.generatedAt : new Date(row.generatedAt)
  return {
    generatedAt: generatedAt.toISOString(),
    summary: {
      ...counts,
      autonomyPercent: pulseAutonomyPercent(counts),
    },
    attentionCount:
      counts.blockedQuestions +
      counts.awaitingApproval +
      counts.failedTasks +
      counts.readyReview,
  }
}

export async function getPulse(deps: Deps, actor: Actor, query: ParsedQuery<"getPulse">): Promise<Pulse> {
  const now = new Date()
  let liveProjects = query.project
    ? [await findProject(deps.db, actor, query.project)]
    : await deps.db.select().from(projects).where(isNull(projects.archivedAt))

  liveProjects = liveProjects.filter((p) => p.archivedAt === null)
  if (actor.kind === "agent" && actor.projectScope) {
    liveProjects = liveProjects.filter((p) => p.id === actor.projectScope)
  }

  if (liveProjects.length === 0) {
    return {
      generatedAt: now.toISOString(),
      summary: {
        activeLeases: 0,
        blockedQuestions: 0,
        awaitingApproval: 0,
        readyReview: 0,
        failedTasks: 0,
        readyTasks: 0,
        waitingTasks: 0,
        completedTasks: 0,
        autonomyPercent: 100,
      },
      attention: [],
      agents: [],
      readyQueue: [],
    }
  }

  const projectIds = liveProjects.map((p) => p.id)
  const projectById = new Map(liveProjects.map((p) => [p.id, p]))
  const issueRows = await deps.db
    .select({
      id: issues.id,
      projectId: issues.projectId,
      number: issues.number,
      title: issues.title,
      state: issues.state,
      priority: issues.priority,
      assigneeUserId: issues.assigneeUserId,
      labels: issues.labels,
      dueDate: issues.dueDate,
      updatedAt: issues.updatedAt,
    })
    .from(issues)
    .where(and(inArray(issues.projectId, projectIds), isNull(issues.archivedAt)))

  const issueMap = new Map<string, PulseIssueSummary>()
  for (const row of issueRows) {
    const project = projectById.get(row.projectId)
    if (!project) continue
    issueMap.set(row.id, {
      id: row.id,
      key: issueKey(project.key, row.number),
      title: row.title,
      state: row.state as IssueState,
      priority: row.priority as Priority,
      projectId: project.id,
      projectKey: project.key,
      assigneeUserId: row.assigneeUserId,
      labels: row.labels,
      dueDate: row.dueDate,
      updatedAt: row.updatedAt.toISOString(),
    })
  }

  const tasks = await listTasksForIssues(deps.db, [...issueMap.keys()])
  const origins = tasks.filter((task) => {
    const issue = issueMap.get(task.issueId)
    if (!issue || issue.state === "done" || issue.state === "canceled") return false
    return task.state === "blocked" || task.state === "failed" || task.state === "ready"
  })
  const downstream = computeDownstreamCounts(tasks, origins)

  const tasksByIssue = new Map<string, Task[]>()
  for (const task of tasks) {
    const list = tasksByIssue.get(task.issueId) ?? []
    list.push(task)
    tasksByIssue.set(task.issueId, list)
  }

  const attention: PulseAttentionItem[] = []
  const readyQueue: PulseReadyTask[] = []
  const agentMap = new Map<string, PulseAgentStatus>()

  const touchAgent = (ref: ActorRef | null, at: string) => {
    if (!ref || ref.kind !== "agent") return null
    const key = actorKey(ref)
    let entry = agentMap.get(key)
    if (!entry) {
      entry = {
        actor: ref,
        active: [],
        blockedCount: 0,
        completedCount: 0,
        failedCount: 0,
        lastActiveAt: at,
      }
      agentMap.set(key, entry)
    } else if (at > entry.lastActiveAt) {
      entry.lastActiveAt = at
    }
    return entry
  }

  let activeLeases = 0
  let blockedQuestions = 0
  let awaitingApproval = 0
  let failedTasks = 0
  let readyTasks = 0
  let waitingTasks = 0
  let completedTasks = 0

  for (const task of tasks) {
    const issue = issueMap.get(task.issueId)
    if (!issue) continue
    const closedIssue = issue.state === "done" || issue.state === "canceled"
    const actorRef = task.lastActor ?? task.claim?.claimedBy ?? task.createdBy
    const attributedAt = task.lastActorAt ?? task.createdAt

    if (task.claim?.claimedBy) {
      const entry = touchAgent(task.claim.claimedBy, attributedAt)
      if (entry && task.state === "claimed" && !closedIssue) entry.active.push({ task, issue })
    }
    if (task.createdBy?.kind === "agent") {
      touchAgent(task.createdBy, task.createdAt)
    }
    if (task.lastActor?.kind === "agent") {
      touchAgent(task.lastActor, attributedAt)
    }

    switch (task.state) {
      case "claimed":
        if (!closedIssue) activeLeases++
        break
      case "blocked": {
        if (task.awaitingApproval) {
          if (!closedIssue) {
            awaitingApproval++
            attention.push({
              id: `approval:${task.id}`,
              kind: "approval",
              leverage: downstream.get(task.id) ?? 0,
              waitingSince: task.createdAt,
              issue,
              task,
              completedTasks: [],
            })
          }
        } else {
          const entry = touchAgent(actorRef, attributedAt)
          if (!closedIssue) {
            blockedQuestions++
            if (entry) entry.blockedCount++
            attention.push({
              id: `question:${task.id}`,
              kind: "question",
              leverage: downstream.get(task.id) ?? 0,
              waitingSince: task.updatedAt,
              issue,
              task,
              completedTasks: [],
            })
          }
        }
        break
      }
      case "failed": {
        const entry = touchAgent(actorRef, attributedAt)
        if (entry) entry.failedCount++
        if (!closedIssue) {
          failedTasks++
          attention.push({
            id: `failed:${task.id}`,
            kind: "failed",
            leverage: downstream.get(task.id) ?? 0,
            waitingSince: task.updatedAt,
            issue,
            task,
            completedTasks: [],
          })
        }
        break
      }
      case "ready":
        if (!closedIssue) {
          readyTasks++
          readyQueue.push({
            task,
            issue,
            downstreamCount: downstream.get(task.id) ?? 0,
          })
        }
        break
      case "waiting":
        if (!closedIssue) waitingTasks++
        break
      case "completed": {
        completedTasks++
        const entry = touchAgent(actorRef, attributedAt)
        if (entry) entry.completedCount++
        break
      }
      case "canceled":
        break
    }
  }

  let readyReview = 0
  for (const issue of issueMap.values()) {
    if (issue.state !== "in_review") continue
    readyReview++
    const issueTasks = tasksByIssue.get(issue.id) ?? []
    const doneTasks = issueTasks.filter((t) => t.state === "completed")
    attention.push({
      id: `review:${issue.id}`,
      kind: "review",
      leverage: doneTasks.length,
      waitingSince: issue.updatedAt,
      issue,
      task: null,
      completedTasks: doneTasks,
    })
  }

  attention.sort((a, b) => {
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    if (kindDiff !== 0) return kindDiff
    if (a.leverage !== b.leverage) return b.leverage - a.leverage
    const prioDiff = PRIORITY_ORDER[a.issue.priority] - PRIORITY_ORDER[b.issue.priority]
    if (prioDiff !== 0) return prioDiff
    return Date.parse(a.waitingSince) - Date.parse(b.waitingSince)
  })

  readyQueue.sort((a, b) => {
    if (a.downstreamCount !== b.downstreamCount) return b.downstreamCount - a.downstreamCount
    const prioDiff = PRIORITY_ORDER[a.issue.priority] - PRIORITY_ORDER[b.issue.priority]
    if (prioDiff !== 0) return prioDiff
    return Date.parse(a.task.createdAt) - Date.parse(b.task.createdAt)
  })

  const agents = [...agentMap.values()].sort(
    (a, b) =>
      b.active.length - a.active.length ||
      b.blockedCount - a.blockedCount ||
      b.lastActiveAt.localeCompare(a.lastActiveAt)
  )

  const autonomyPercent = pulseAutonomyPercent({
    activeLeases,
    blockedQuestions,
    awaitingApproval,
    failedTasks,
    readyTasks,
    completedTasks,
  })

  return {
    generatedAt: now.toISOString(),
    summary: {
      activeLeases,
      blockedQuestions,
      awaitingApproval,
      readyReview,
      failedTasks,
      readyTasks,
      waitingTasks,
      completedTasks,
      autonomyPercent,
    },
    attention,
    agents,
    readyQueue,
  }
}
