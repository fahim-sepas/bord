// Human-friendly, aligned output. Every command can also print raw JSON
// (`--json`); these formatters only handle the default text mode.
import type {
  ActorRef,
  InboxItem,
  Issue,
  IssueRelation,
  Me,
  Project,
  Task,
  TimelineEntry,
  User,
} from "@bord/contracts"

/** `(userId) => username or —`, built from a loaded user directory. */
export type NameLookup = (userId: string | null) => string

export function table(header: string[], rows: string[][]): string {
  const columns = header.length
  const widths: number[] = []
  for (let column = 0; column < columns; column++) {
    let width = header[column]?.length ?? 0
    for (const row of rows) {
      width = Math.max(width, (row[column] ?? "").length)
    }
    widths.push(width)
  }
  const render = (row: string[]) =>
    row
      .map((cell, column) =>
        column === columns - 1 ? cell : cell.padEnd(widths[column] ?? 0)
      )
      .join("  ")
      .trimEnd()
  return [render(header), ...rows.map(render)].join("\n")
}

export function plural(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`
}

/** `2026-12-05T14:03:09.000Z` → `2026-12-05 14:03` (UTC as sent). */
export function formatTimestamp(iso: string): string {
  return iso.length >= 16 ? iso.slice(0, 16).replace("T", " ") : iso
}

export function actorLabel(actor: ActorRef | null | undefined): string {
  return actor?.displayName ?? "unknown"
}

export function userName(users: User[], userId: string | null): string {
  if (!userId) return "—"
  return users.find((user) => user.id === userId)?.username ?? userId
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim()
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine
}

function listOrNone(items: readonly string[]): string {
  return items.length === 0 ? "—" : items.join(", ")
}

// ── me ─────────────────────────────────────────────────────────────────────

export function formatMe(me: Me, projectName?: string): string {
  const { actor, user } = me
  const identity =
    actor.kind === "agent"
      ? `${actor.agentName} (agent, on behalf of ${actor.ownerUsername})`
      : actor.kind === "user"
        ? `${actor.username} (person)`
        : actor.displayName
  const scope = me.projectScope
    ? (projectName ?? me.projectScope)
    : "none (all projects)"
  return [
    `acting as   ${identity}`,
    `display     ${actor.displayName}`,
    `person      ${user.displayName} <${user.username}> · ${user.role}`,
    `project     ${scope}`,
  ].join("\n")
}

// ── projects ───────────────────────────────────────────────────────────────

export function formatProjects(projects: Project[]): string {
  return table(
    ["KEY", "NAME", "CHANNEL", "AGENT APPROVAL", "ARCHIVED"],
    projects.map((project) => [
      project.key,
      truncate(project.name, 40),
      project.boardChannel,
      project.requireAgentTaskApproval ? "on" : "off",
      project.archived ? "yes" : "no",
    ])
  )
}

// ── issues ─────────────────────────────────────────────────────────────────

export function formatIssueTable(issues: Issue[], name: NameLookup): string {
  return table(
    ["KEY", "STATE", "PRIORITY", "ASSIGNEE", "LABELS", "TITLE"],
    issues.map((issue) => [
      issue.needsInput ? `!${issue.key}` : issue.key,
      issue.state,
      issue.priority,
      name(issue.assigneeUserId),
      listOrNone(issue.labels),
      truncate(issue.title, 80),
    ])
  )
}

export type IssueSections = {
  relations: IssueRelation[]
  tasks: Task[]
  timeline: TimelineEntry[]
  /** Section names whose routes answered 501 on this server. */
  unavailable: string[]
}

export function formatIssueDetail(
  issue: Issue,
  name: NameLookup,
  sections: IssueSections
): string {
  const lines: string[] = [`${issue.key}  ${issue.title}`, ""]
  const field = (label: string, value: string) =>
    lines.push(`  ${label.padEnd(12)}${value}`)
  field("state", issue.state)
  field("priority", issue.priority)
  field("project", issue.projectKey)
  field("assignee", name(issue.assigneeUserId))
  field("labels", listOrNone(issue.labels))
  field("estimate", issue.estimate === null ? "—" : String(issue.estimate))
  field("due", issue.dueDate ?? "—")
  field("needs input", issue.needsInput ? "yes" : "no")
  field(
    "created",
    `${actorLabel(issue.createdBy)} at ${formatTimestamp(issue.createdAt)}`
  )
  field("updated", formatTimestamp(issue.updatedAt))
  field("thread", issue.boardThreadId ?? "—")
  field("id", issue.id)

  lines.push("", "Description", "───────────")
  const description = issue.description.trim()
  lines.push(description === "" ? "  (none)" : indent(description, "  "))

  lines.push("", sectionTitle("Relations", sections.relations.length))
  if (sections.unavailable.includes("relations")) {
    lines.push("  not implemented on this server yet")
  } else if (sections.relations.length === 0) {
    lines.push("  none")
  } else {
    const width =
      sections.relations.reduce(
        (max, relation) => Math.max(max, relation.type.length),
        0
      ) + 2
    for (const relation of sections.relations) {
      lines.push(
        `  ${relation.type.padEnd(width)}${relation.issue.key}  ${truncate(
          relation.issue.title,
          60
        )}  (${relation.issue.state})`
      )
    }
  }

  lines.push("", sectionTitle("Tasks", sections.tasks.length))
  if (sections.unavailable.includes("tasks")) {
    lines.push("  not implemented on this server yet")
  } else if (sections.tasks.length === 0) {
    lines.push("  none")
  } else {
    lines.push(indent(formatTaskTable(sections.tasks), "  "))
    const notes = taskNotes(sections.tasks)
    if (notes.length > 0) lines.push("", ...notes.map((line) => `  ${line}`))
  }

  lines.push("", sectionTitle("Timeline", sections.timeline.length))
  if (sections.unavailable.includes("timeline")) {
    lines.push("  not implemented on this server yet")
  } else if (sections.timeline.length === 0) {
    lines.push("  no entries")
  } else {
    lines.push(indent(formatTimeline(sections.timeline, name), "  "))
  }

  return lines.join("\n")
}

function sectionTitle(label: string, count: number): string {
  return count === 0 ? label : `${label} (${count})`
}

function indent(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => (line === "" ? "" : `${prefix}${line}`))
    .join("\n")
}

// ── tasks ──────────────────────────────────────────────────────────────────

export function formatTaskTable(tasks: Task[]): string {
  return table(
    ["ID", "STATE", "CLAIMED BY", "UNTIL", "NEEDS", "TEXT"],
    tasks.map((task) => [
      task.id,
      task.awaitingApproval ? `${task.state} (approval)` : task.state,
      task.claim ? actorLabel(task.claim.claimedBy) : "—",
      task.claim ? formatTimestamp(task.claim.until) : "—",
      listOrNone(task.needs),
      truncate(task.text, 70),
    ])
  )
}

/** Blocked questions and approval holds, one line each; empty when none. */
export function taskNotes(tasks: Task[]): string[] {
  const lines: string[] = []
  for (const task of tasks) {
    if (task.blocked) {
      const kind = task.blocked.kind ? `[${task.blocked.kind}] ` : ""
      lines.push(
        `${task.id} blocked: ${kind}${truncate(task.blocked.reason, 160)}`
      )
    }
  }
  return lines
}

export function formatTask(task: Task): string {
  const lines = [
    `task ${task.id}  ${task.state}${task.awaitingApproval ? " (approval)" : ""}`,
    `  ${truncate(task.text, 200)}`,
  ]
  if (task.claim) {
    lines.push(
      `  claimed by ${actorLabel(task.claim.claimedBy)} until ${formatTimestamp(
        task.claim.until
      )}`
    )
  }
  if (task.needs.length > 0) lines.push(`  needs ${task.needs.join(", ")}`)
  if (task.blocked) {
    lines.push(
      `  blocked${task.blocked.kind ? ` (${task.blocked.kind})` : ""}: ${truncate(
        task.blocked.reason,
        300
      )}`
    )
  }
  if (task.result) lines.push(`  result: ${truncate(task.result, 300)}`)
  if (task.reason) lines.push(`  reason: ${truncate(task.reason, 300)}`)
  return lines.join("\n")
}

// ── timeline ───────────────────────────────────────────────────────────────

/** Friendly names for change fields in the timeline. */
const CHANGE_FIELD_LABELS: Record<string, string> = {
  assigneeUserId: "assignee",
  dueDate: "due",
}

export function formatTimeline(
  entries: TimelineEntry[],
  name?: NameLookup
): string {
  return entries.map((entry) => formatTimelineEntry(entry, name)).join("\n")
}

export function formatTimelineEntry(
  entry: TimelineEntry,
  name?: NameLookup
): string {
  const at = formatTimestamp(entry.at)
  switch (entry.kind) {
    case "comment": {
      const author = entry.comment.authorDisplay
      return [
        `${at}  ${author}  comment`,
        `  ${truncate(entry.comment.body, 400)}`,
      ].join("\n")
    }
    case "issue_created":
      return `${at}  ${actorLabel(entry.actor)}  issue created`
    case "issue_updated": {
      const changes = entry.changes
        .map(
          (change) =>
            `${changeFieldLabel(change.field)}: ${renderChangeValue(
              change.field,
              change.from,
              name
            )} → ${renderChangeValue(change.field, change.to, name)}`
        )
        .join(", ")
      const note = entry.note ? `  (${entry.note})` : ""
      return `${at}  ${actorLabel(entry.actor)}  issue updated  ${changes}${note}`
    }
    case "task_event": {
      const head = `${at}  ${actorLabel(entry.actor)}  task ${entry.taskId} → ${entry.state}`
      const text = entry.text.trim()
      return text === "" ? head : `${head}\n  ${truncate(text, 300)}`
    }
  }
}

function changeFieldLabel(field: string): string {
  return CHANGE_FIELD_LABELS[field] ?? field
}

/** User ids in a change become usernames; other values render as the Issue shape has them. */
function renderChangeValue(
  field: string,
  value: unknown,
  name?: NameLookup
): string {
  if (field === "assigneeUserId" && typeof value === "string" && name) {
    return name(value)
  }
  return renderValue(value)
}

function renderValue(value: unknown): string {
  if (value === null || value === undefined) return "none"
  if (Array.isArray(value))
    return value.length === 0 ? "none" : value.join(", ")
  if (typeof value === "string") return value === "" ? '""' : value
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  return JSON.stringify(value)
}

// ── inbox ──────────────────────────────────────────────────────────────────

export function formatInbox(items: InboxItem[]): string {
  return table(
    ["ID", "KIND", "ISSUE", "SUMMARY", "WHEN", "READ"],
    items.map((item) => [
      item.id,
      item.kind,
      item.issueKey,
      truncate(item.summary, 70),
      formatTimestamp(item.createdAt),
      item.readAt ? "yes" : "no",
    ])
  )
}
