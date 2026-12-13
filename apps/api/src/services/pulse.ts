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
  type Task,
} from "@bord/contracts"
import { type Db, issues, projects } from "@bord/db"
import type { MessageView } from "@vercel/board"
import { and, eq, inArray, isNull } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { BoardService } from "../board/index.ts"
import { findProject } from "./projects.ts"
import { listChannelTaskMessages, taskIssueId, toTasks } from "./tasks.ts"

type Deps = { db: Db; board: BoardService }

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
export function computeDownstreamCounts(tasks: Task[]): Map<string, number> {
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
  for (const task of tasks) {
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

export async function getPulse(
  deps: Deps,
  actor: Actor,
  query: ParsedQuery<"getPulse">
): Promise<Pulse> {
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
  const client = deps.board.gateway.as(actor)

  const [issueRows, channelMessageLists] = await Promise.all([
    deps.db
      .select()
      .from(issues)
      .where(and(inArray(issues.projectId, projectIds), isNull(issues.archivedAt))),
    Promise.all(
      liveProjects.map(async (project) => {
        try {
          return await listChannelTaskMessages((q) => client.tasks.list(q), {
            channel: project.boardChannel,
            label: [],
          })
        } catch (error) {
          console.error(`getPulse: couldn't read tasks in ${project.boardChannel}`, error)
          return [] as MessageView[]
        }
      })
    ),
  ])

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

  const liveMessages = channelMessageLists
    .flat()
    .filter((message) => {
      const id = taskIssueId(message)
      return id !== null && issueMap.has(id)
    })

  const tasks = await toTasks(deps.db, liveMessages)
  const downstream = computeDownstreamCounts(tasks)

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

    if (task.claim?.claimedBy) {
      const entry = touchAgent(task.claim.claimedBy, task.updatedAt)
      if (entry && task.state === "claimed" && !closedIssue) entry.active.push({ task, issue })
    }
    if (task.createdBy?.kind === "agent") {
      touchAgent(task.createdBy, task.createdAt)
    }
    if (task.lastActor?.kind === "agent") {
      touchAgent(task.lastActor, task.updatedAt)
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
          const entry = touchAgent(actorRef, task.updatedAt)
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
        const entry = touchAgent(actorRef, task.updatedAt)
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
        const entry = touchAgent(actorRef, task.updatedAt)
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

  const flowing = activeLeases + completedTasks + readyTasks
  const stalled = blockedQuestions + awaitingApproval + failedTasks
  const totalSignal = flowing + stalled
  const autonomyPercent = totalSignal === 0 ? 100 : Math.round((flowing / totalSignal) * 100)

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
