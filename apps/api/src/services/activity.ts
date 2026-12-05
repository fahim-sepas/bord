import {
  type ActivityEntry,
  type ActivityIssue,
  type ActivityProject,
  type ActivityTask,
  type ActorRef,
  BORD_SYSTEM_ACTOR,
  issueKey,
  type ParsedQuery,
  TASK_ISSUE_LABEL,
  TaskState,
} from "@bord/contracts"
import { type Db, eventLog, issues, projects } from "@bord/db"
import type { BoardEventView, MessageView } from "@vercel/board"
import { inArray } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { BoardActorClient } from "../board/gateway.ts"
import type { BoardService } from "../board/index.ts"
import { resolveBoardActors } from "./actors.ts"
import { actorIdsOf, toComment } from "./comments.ts"
import { EVENT_LABEL } from "./issues.ts"
import { findProject } from "./projects.ts"
import { eventActor, firstLine, TASK_EVENTS, toFieldChanges, toNote } from "./timeline.ts"

/** Every project channel lives under this subtree (`projects/api`). */
const PROJECTS_SUBTREE = "projects/"
/** Board answers at most this many with `last`. */
const LAST_MAX = 100
/** Forward reads (`after`) scan ≈200 events per call; stop after this many calls. */
const MAX_FORWARD_PAGES = 10

/**
 * The activity feed: board's event feed over the project channels, read as
 * the caller (board narrows a project-scoped agent), turned into entries with
 * people, issues and projects resolved. Without `after` it answers the newest
 * events; with it, what happened since.
 */
export async function listActivity(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  query: ParsedQuery<"listActivity">
): Promise<{ items: ActivityEntry[]; cursor: string }> {
  const gateway = deps.board.gateway.as(actor)
  const scope = actor.kind === "agent" ? actor.projectScope : null
  const projectRef = query.project ?? scope
  const channel = projectRef ? (await findProject(deps.db, actor, projectRef)).boardChannel : PROJECTS_SUBTREE

  let events: BoardEventView[]
  let cursor: string
  if (query.after) {
    events = []
    cursor = query.after
    for (let page = 0; page < MAX_FORWARD_PAGES; page++) {
      const read = await gateway.events({ after: cursor, channel })
      events.push(...read.events)
      if (read.cursor === cursor) break
      cursor = read.cursor
    }
  } else {
    // Ask for the most board gives: `who` filters after, and some events
    // (a task root's `message.posted` beside its `task.created`) are dropped.
    const read = await gateway.events({ last: LAST_MAX, channel })
    events = read.events
    cursor = read.cursor
  }

  let items = (await toEntries(deps.db, gateway, events, { live: !!query.after })).reverse()
  if (query.who !== "everyone") {
    const kind = query.who === "agents" ? "agent" : "user"
    items = items.filter((entry) => actorOf(entry)?.kind === kind)
  }
  if (!query.after) items = items.slice(0, query.limit)
  return { items, cursor }
}

function actorOf(entry: ActivityEntry): ActorRef | null {
  return entry.kind === "message" ? entry.message.author : entry.actor
}

/** What an event is about, before anything is resolved. */
type Raw =
  | { kind: "issue_created"; event: BoardEventView; message: MessageView }
  | { kind: "issue_updated"; event: BoardEventView; message: MessageView }
  | { kind: "message"; event: BoardEventView; message: MessageView }
  | { kind: "task_event"; event: BoardEventView; message: MessageView }

function classify(event: BoardEventView): Raw | null {
  const message = event.message
  if (!message) return null
  if (event.type === "message.posted") {
    if (message.deleted) return null
    if (message.re === null) {
      // A task root shows as its `task.created`.
      if (message.task) return null
      if (message.labels["bord.kind"] === "issue") return { kind: "issue_created", event, message }
      return { kind: "message", event, message }
    }
    if (EVENT_LABEL in message.labels) return { kind: "issue_updated", event, message }
    return { kind: "message", event, message }
  }
  if (event.type in TASK_EVENTS) return { kind: "task_event", event, message }
  return null
}

/**
 * `live`: the events were read forward, each with its message as the event
 * left it. Otherwise (`last`) board answers each with its message as it is now.
 */
async function toEntries(
  db: Db,
  gateway: BoardActorClient,
  events: BoardEventView[],
  { live }: { live: boolean }
): Promise<ActivityEntry[]> {
  const raws = events.flatMap((event) => classify(event) ?? [])
  if (raws.length === 0) return []

  // Replies carry no issue label: find their thread root, an issue's (in our
  // table) or a task's (on board).
  const replyRoots = [...new Set(raws.flatMap((r) => (r.message.re ? [r.message.re] : [])))]
  const issueByRoot = new Map<string, string>()
  if (replyRoots.length) {
    const rows = await db
      .select({ id: issues.id, root: issues.boardThreadId })
      .from(issues)
      .where(inArray(issues.boardThreadId, replyRoots))
    for (const row of rows) if (row.root) issueByRoot.set(row.root, row.id)
  }
  const taskRoots = new Map<string, MessageView>()
  await Promise.all(
    replyRoots
      .filter((root) => !issueByRoot.has(root))
      .map(async (root) => {
        try {
          const thread = await gateway.thread(root, { limit: 1 })
          taskRoots.set(root, thread.message)
        } catch {
          // Gone, or out of the caller's reach: the entry keeps no issue.
        }
      })
  )

  const issueIdOf = (raw: Raw): string | null => {
    const own = raw.message.labels[TASK_ISSUE_LABEL]
    if (own) return own
    const root = raw.message.re
    if (!root) return null
    return issueByRoot.get(root) ?? taskRoots.get(root)?.labels[TASK_ISSUE_LABEL] ?? null
  }

  const issueIds = [...new Set(raws.flatMap((r) => issueIdOf(r) ?? []))]
  const issueRows = issueIds.length
    ? await db
        .select({ id: issues.id, number: issues.number, title: issues.title, projectId: issues.projectId })
        .from(issues)
        .where(inArray(issues.id, issueIds))
    : []
  const projectRows = await db.select({ id: projects.id, key: projects.key, channel: projects.boardChannel }).from(projects)
  const projectById = new Map(projectRows.map((p) => [p.id, p]))
  const projectByChannel = new Map(projectRows.map((p) => [p.channel, p]))
  const issueById = new Map(issueRows.map((row) => [row.id, row]))

  const updates = raws.filter((r) => r.kind === "issue_updated").map((r) => r.message.id)
  const diffs = updates.length
    ? await db
        .select({ messageId: eventLog.messageId, data: eventLog.data })
        .from(eventLog)
        .where(inArray(eventLog.messageId, updates))
    : []
  const diffOf = new Map(diffs.map((d) => [d.messageId!, d.data]))

  const actors = await resolveBoardActors(db, [
    ...actorIdsOf(raws.map((r) => r.message)),
    ...[...taskRoots.values()].map((m) => m.by.actor),
    ...raws.flatMap((r) => eventActor(r.event) ?? []),
  ])
  // Board's own code (`board:client`, watchers) and events with no author are bord's.
  const who = (id: string | null | undefined): ActorRef | null => {
    if (!id || id.startsWith("board:")) return BORD_SYSTEM_ACTOR
    return actors.get(id) ?? null
  }

  const out: ActivityEntry[] = []
  for (const raw of raws) {
    const { event, message } = raw
    const issueId = issueIdOf(raw)
    const row = issueId ? issueById.get(issueId) : undefined
    const projectRow = row ? projectById.get(row.projectId) : projectByChannel.get(message.channel)
    const project: ActivityProject | null = projectRow ? { id: projectRow.id, key: projectRow.key } : null
    let issue: ActivityIssue | null = null
    if (issueId && row && projectRow) {
      issue = { id: issueId, key: issueKey(projectRow.key, row.number), title: row.title }
    } else if (issueId) {
      // Hard-deleted since: board's copy still says which issue it was.
      const key = message.labels["bord.key"] ?? (message.re ? taskRoots.get(message.re)?.labels["bord.key"] : undefined)
      if (key) issue = { id: issueId, key, title: null }
    }
    const base = { id: event.cursor, at: event.createdAt, project, issue }

    switch (raw.kind) {
      case "issue_created":
        out.push({ ...base, kind: "issue_created", actor: who(message.by.actor) })
        break
      case "issue_updated": {
        const data = diffOf.get(message.id)
        out.push({
          ...base,
          kind: "issue_updated",
          actor: who(message.by.actor),
          changes: toFieldChanges(data),
          // No diff in event_log (written before it kept them): the event message says it.
          note: toNote(data) ?? (data ? null : firstLine(message.text)),
        })
        break
      }
      case "message": {
        const root = message.re ? taskRoots.get(message.re) : undefined
        const task: ActivityTask | null = root ? { id: root.id, title: firstLine(root.text) } : null
        out.push({
          ...base,
          kind: "message",
          thread: message.re === null ? "channel" : root ? "task" : "issue",
          task,
          message: toComment(message, actors),
        })
        break
      }
      case "task_event": {
        const meta = TASK_EVENTS[event.type]!
        const state = TaskState.safeParse(meta.state ?? (live ? message.task?.state : undefined))
        const payload = event.payload as { result?: string | null; reason?: string | null }
        out.push({
          ...base,
          kind: "task_event",
          actor: who(eventActor(event)),
          task: { id: message.id, title: firstLine(message.text) },
          event: event.type,
          state: state.success ? state.data : null,
          detail: payload.result ?? payload.reason ?? null,
        })
        break
      }
    }
  }
  return out
}
