// Compact, human-readable renderings of bord API objects for MCP tool results.
// Every tool returns this text plus the raw JSON, so an agent can read either.
import type {
  ActorRef,
  ClaimedTask,
  CreatedTask,
  InboxItem,
  Issue,
  IssueRelation,
  Me,
  Page,
  Project,
  Pulse,
  RenewedTask,
  Task,
  TaskWait,
  TimelineEntry,
} from "@bord/contracts"

const NOTE_MAX = 240
const BODY_MAX = 600

function shorten(text: string, max = NOTE_MAX): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

export function actorLabel(actor: ActorRef | null | undefined): string {
  if (!actor) return "unknown"
  if (actor.kind === "system") return actor.displayName
  return actor.kind === "agent"
    ? actor.displayName
    : `${actor.displayName} (@${actor.username})`
}

/** `(userId) => username`, from `users.list`, for user ids in timeline changes. */
export type UserNameLookup = (userId: string) => string | undefined

const CHANGE_FIELD_LABELS: Record<string, string> = {
  assigneeUserId: "assignee",
  dueDate: "due",
}

function changeFieldLabel(field: string): string {
  return CHANGE_FIELD_LABELS[field] ?? field
}

function renderChangeValue(
  field: string,
  value: unknown,
  names?: UserNameLookup
): string {
  if (field === "assigneeUserId" && typeof value === "string") {
    return names?.(value) ?? value
  }
  if (value === null || value === undefined) return "none"
  if (Array.isArray(value)) {
    return value.length === 0 ? "none" : value.join(", ")
  }
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

function pageText<T>(
  page: Page<T>,
  empty: string,
  render: (item: T) => string
): string {
  if (page.items.length === 0) return empty
  const lines = page.items.map(render)
  if (page.nextCursor) {
    lines.push(`… more results (pass cursor="${page.nextCursor}")`)
  }
  return lines.join("\n")
}

export function renderMe(me: Me, baseUrl: string): string {
  const actor = me.actor
  const identity =
    actor.kind === "agent"
      ? `You are agent "${actor.agentName}" acting for ${me.user.displayName} (@${me.user.username}) — shown as "${actor.displayName}".`
      : `You are ${me.user.displayName} (@${me.user.username}), a person.`
  const scope = me.projectScope
    ? `Agent key scope: project ${me.projectScope} only.`
    : "Agent key scope: all projects."
  return [
    identity,
    scope,
    `Owner role: ${me.user.role}. bord API: ${baseUrl}`,
  ].join("\n")
}

export function renderProject(project: Project): string {
  const bits = [
    project.archived ? "archived" : null,
    project.requireAgentTaskApproval ? "agent tasks need human approval" : null,
  ].filter(Boolean)
  const suffix = bits.length > 0 ? ` (${bits.join("; ")})` : ""
  const description = project.description
    ? ` — ${shorten(project.description, 120)}`
    : ""
  return `${project.key}: ${project.name}${suffix}${description}\n  channel ${project.boardChannel}, id ${project.id}`
}

export function renderProjects(page: Page<Project>): string {
  return pageText(page, "No projects.", renderProject)
}

export function renderIssueLine(issue: Issue): string {
  const flags = [
    issue.state,
    issue.priority !== "none" ? `priority ${issue.priority}` : null,
    issue.needsInput ? "needs input" : null,
  ].filter(Boolean)
  return `${issue.key} [${flags.join(", ")}] ${issue.title}`
}

export function renderIssues(page: Page<Issue>): string {
  return pageText(page, "No issues match those filters.", renderIssueLine)
}

export function renderIssueDetail(
  issue: Issue,
  tasks: Page<Task> | null,
  relations: Page<IssueRelation> | null,
  unavailable: string[] = []
): string {
  const lines = [
    `${issue.key}  ${issue.title}`,
    `state: ${issue.state}`,
    `priority: ${issue.priority} · assignee: ${issue.assigneeUserId ?? "unassigned"} · estimate: ${issue.estimate ?? "—"} · due: ${issue.dueDate ?? "—"}`,
    `project: ${issue.projectKey} · labels: ${issue.labels.length > 0 ? issue.labels.join(", ") : "none"}${issue.needsInput ? " · NEEDS INPUT" : ""}${issue.archivedAt ? " · ARCHIVED" : ""}`,
  ]
  if (issue.description.trim() !== "") {
    lines.push("description:", issue.description.trim())
  }
  if (!tasks) {
    lines.push("tasks: unavailable")
  } else {
    lines.push(
      tasks.items.length === 0
        ? "tasks: none"
        : `tasks (${tasks.items.length}):\n${tasks.items.map(renderTask).join("\n")}`
    )
  }
  if (!relations) {
    lines.push("relations: unavailable")
  } else {
    lines.push(
      relations.items.length === 0
        ? "relations: none"
        : `relations (${relations.items.length}):\n${relations.items
            .map(
              (relation) =>
                `  ${relation.type} ${relation.issue.key} [${relation.issue.state}] ${relation.issue.title}`
            )
            .join("\n")}`
    )
  }
  if (tasks?.nextCursor) {
    lines.push(`… more tasks (cursor="${tasks.nextCursor}")`)
  }
  if (relations?.nextCursor) {
    lines.push(`… more relations (cursor="${relations.nextCursor}")`)
  }
  for (const note of unavailable) lines.push(`note: ${note}`)
  return lines.join("\n")
}

export function renderTask(task: Task): string {
  const lines = [`${task.id} [${task.state}] ${shorten(task.text, 300)}`]
  const facts: string[] = []
  if (task.createdBy) facts.push(`created by ${actorLabel(task.createdBy)}`)
  if (task.assignedTo) facts.push(`assigned to ${task.assignedTo}`)
  if (task.needs.length > 0) facts.push(`needs ${task.needs.join(", ")}`)
  if (task.awaitingApproval) facts.push("awaiting human approval")
  if (facts.length > 0) lines.push(`  ${facts.join(" · ")}`)
  if (task.claim) {
    lines.push(
      `  claim: ${actorLabel(task.claim.claimedBy)} until ${task.claim.until}`
    )
  }
  if (task.blocked) {
    lines.push(
      `  blocked${task.blocked.kind ? ` (${task.blocked.kind})` : ""}: ${task.blocked.reason}`
    )
  }
  if (task.result) lines.push(`  result: ${task.result}`)
  if (task.reason) lines.push(`  reason: ${task.reason}`)
  return lines.join("\n")
}

export function renderTaskWait(wait: TaskWait, from?: string): string {
  const head =
    wait.reason === "state"
      ? `Task ${wait.task.id} is now ${wait.task.state}${from ? ` (was ${from})` : ""}.`
      : wait.reason === "reply"
        ? `Someone replied while task ${wait.task.id} is still ${wait.task.state}: read it below.`
        : `Still ${wait.task.state} after waiting: nothing changed yet. Call wait_for_task again to keep waiting.`
  const lines = [head, renderTask(wait.task)]
  const list = (title: string, comments: TaskWait["replies"]) => {
    if (comments.length === 0) return
    lines.push(title)
    for (const c of comments) lines.push(`- ${c.authorDisplay} (${c.createdAt}): ${shorten(c.body, 1000)}`)
  }
  list("Latest replies in the task's thread (oldest first):", wait.replies)
  list("New comments on the issue (oldest first):", wait.comments)
  return lines.join("\n")
}

export function renderTasks(page: Page<Task>, issueKey?: string): string {
  return pageText(
    page,
    issueKey ? `No tasks on ${issueKey}.` : "No tasks match those filters.",
    renderTask
  )
}

export function renderClaimedTask(claim: ClaimedTask): string {
  return [
    `Claimed task ${claim.task.id} (epoch ${claim.epoch}) until ${claim.until}.`,
    `Claim token: ${claim.token}`,
    "Keep the token: renew_task, release_task, complete_task, fail_task and block_task_with_question all need it. Renew before the lease expires.",
    renderTask(claim.task),
  ].join("\n")
}

export function renderCreatedTask(created: CreatedTask): string {
  const lines = [`Created task ${created.task.id} [${created.task.state}].`, renderTask(created.task)]
  if (created.claim) {
    lines.push(
      `Claimed (epoch ${created.claim.epoch}) until ${created.claim.until}. Claim token: ${created.claim.token}`
    )
  } else if (created.task.awaitingApproval) {
    lines.push("A human must approve this task before it becomes ready.")
  } else if (created.task.state === "waiting") {
    lines.push("Waiting on its `needs` tasks; it becomes ready automatically.")
  }
  return lines.join("\n")
}

export function renderRenewedTask(renewed: RenewedTask): string {
  return `Renewed task ${renewed.task.id}; lease now until ${renewed.until}.\n${renderTask(renewed.task)}`
}

export function renderTimeline(
  page: Page<TimelineEntry>,
  names?: UserNameLookup
): string {
  return pageText(page, "The timeline is empty.", (entry) => {
    const at = entry.at
    switch (entry.kind) {
      case "comment":
        return `${at} comment ${actorLabel(entry.comment.author)}: ${shorten(entry.comment.body, BODY_MAX)}`
      case "issue_created":
        return `${at} issue created by ${actorLabel(entry.actor)}`
      case "issue_updated": {
        const changes = entry.changes
          .map(
            (change) =>
              `${changeFieldLabel(change.field)}: ${renderChangeValue(change.field, change.from, names)} → ${renderChangeValue(change.field, change.to, names)}`
          )
          .join("; ")
        const note = entry.note ? ` (${entry.note})` : ""
        return `${at} issue updated by ${actorLabel(entry.actor)}: ${changes}${note}`
      }
      case "task_event":
        return `${at} task ${entry.taskId} ${entry.state} by ${actorLabel(entry.actor)}: ${shorten(entry.text, BODY_MAX)}`
      default:
        return `${at} ${JSON.stringify(entry)}`
    }
  })
}

export function renderInbox(page: Page<InboxItem>): string {
  return pageText(page, "Your inbox is empty.", (item) => {
    const unread = item.readAt ? "" : "[unread] "
    return `${unread}${item.kind} ${item.issueKey} ${item.issueTitle} — ${shorten(item.summary)} (${item.createdAt})`
  })
}

export function renderPulse(pulse: Pulse): string {
  const s = pulse.summary
  const lines = [
    `Pulse (${pulse.generatedAt}): ${s.activeLeases} active leases · ${s.readyTasks} ready · ${s.blockedQuestions} questions · ${s.awaitingApproval} approvals · ${s.readyReview} in review · ${s.failedTasks} failed · autonomy ${s.autonomyPercent}%`,
  ]
  if (pulse.readyQueue.length > 0) {
    lines.push("Highest-leverage ready tasks:")
    for (const item of pulse.readyQueue.slice(0, 10)) {
      const unlock = item.downstreamCount > 0 ? ` (unlocks ${item.downstreamCount})` : ""
      lines.push(
        `- ${item.issue.key} task ${item.task.id}${unlock}: ${shorten(item.task.text, 160)}`
      )
    }
  }
  if (pulse.attention.length > 0) {
    lines.push("Needs human attention:")
    for (const item of pulse.attention.slice(0, 10)) {
      lines.push(
        `- [${item.kind}] ${item.issue.key} ${item.issue.title}${item.leverage > 0 ? ` (leverage ${item.leverage})` : ""}`
      )
    }
  }
  return lines.join("\n")
}
