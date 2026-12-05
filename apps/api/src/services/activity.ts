import {
  type ActivityEntry,
  type ActivityPage,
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
import { and, inArray } from "drizzle-orm"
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
/** Board thread reads in flight at once, per request (board's pool is small). */
const ROOT_READS = 4
/** Task roots remembered across requests. */
const ROOT_CACHE_MAX = 5_000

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
): Promise<ActivityPage> {
  const gateway = deps.board.gateway.as(actor)
  const scope = actor.kind === "agent" ? actor.projectScope : null
  const projectRef = query.project ?? scope
  const channel = projectRef ? (await findProject(deps.db, actor, projectRef)).boardChannel : PROJECTS_SUBTREE

  let events: BoardEventView[]
  let cursor: string
  let more = false
  if (query.after) {
    events = []
    cursor = query.after
    more = true
    for (let page = 0; page < MAX_FORWARD_PAGES; page++) {
      const read = await gateway.events({ after: cursor, channel })
      events.push(...read.events)
      if (read.cursor === cursor) {
        more = false
        break
      }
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
  return { items, cursor, more }
}

function actorOf(entry: ActivityEntry): ActorRef | null {
  return entry.kind === "message" ? entry.message.author : entry.actor
}

/** What an event is about, before anything is resolved. */
type Raw = { kind: ActivityEntry["kind"]; event: BoardEventView; message: MessageView }

function isTaskRoot(message: MessageView) {
  return message.re === null && (!!message.task || message.labels["bord.kind"] === "task")
}

/**
 * `taskIds`: tasks created in the same batch. Read forward, a task root's
 * `message.posted` comes before its `task.created`, so it doesn't say it's a
 * task yet.
 */
function classify(event: BoardEventView, taskIds: Set<string>): Raw | null {
  const message = event.message
  if (!message) return null
  if (event.type === "message.posted") {
    if (message.deleted) return null
    if (message.re === null) {
      // A task root shows as its `task.created`.
      if (isTaskRoot(message) || taskIds.has(message.id)) return null
      if (message.labels["bord.kind"] === "issue") return { kind: "issue_created", event, message }
      return { kind: "message", event, message }
    }
    if (EVENT_LABEL in message.labels) return { kind: "issue_updated", event, message }
    return { kind: "message", event, message }
  }
  if (event.type in TASK_EVENTS) return { kind: "task_event", event, message }
  return null
}

/** A task's root message, as far as the feed needs it. Never changes once it's a task. */
type TaskRoot = { id: string; channel: string; title: string; labels: Record<string, string> }

const taskRootCache = new Map<string, TaskRoot>()

function rememberTaskRoot(message: MessageView): TaskRoot {
  const root = { id: message.id, channel: message.channel, title: firstLine(message.text), labels: message.labels }
  taskRootCache.delete(root.id)
  taskRootCache.set(root.id, root)
  if (taskRootCache.size > ROOT_CACHE_MAX) taskRootCache.delete(taskRootCache.keys().next().value!)
  return root
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function inBatches<T>(items: T[], limit: number, work: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += limit) await Promise.all(items.slice(i, i + limit).map(work))
}

/**
 * `live`: the events were read forward, each with its message as the event
 * left it. Otherwise (`last`) board answers each with its message as it is now.
 *
 * Labels on board are anyone's to write, so an issue is taken from them only
 * when it belongs to the project whose channel the message is in, and an
 * issue's creation or edit only from its own thread.
 */
async function toEntries(
  db: Db,
  gateway: BoardActorClient,
  events: BoardEventView[],
  { live }: { live: boolean }
): Promise<ActivityEntry[]> {
  const taskIds = new Set(events.flatMap((e) => (e.type === "task.created" && e.message ? [e.message.id] : [])))
  const raws = events.flatMap((event) => classify(event, taskIds) ?? [])
  if (raws.length === 0) return []

  // Task roots: the batch's own task events carry them; others come from the
  // cache or, once, from board.
  const taskRoots = new Map<string, TaskRoot>()
  for (const raw of raws) {
    if (raw.kind === "task_event" && raw.message.re === null) taskRoots.set(raw.message.id, rememberTaskRoot(raw.message))
  }

  // Replies carry no issue label: their thread root says which issue, an
  // issue's root (in our table) or a task's (on board).
  const replyRoots = [...new Set(raws.flatMap((r) => (r.message.re ? [r.message.re] : [])))]
  const issueByRoot = new Map<string, string>()
  if (replyRoots.length) {
    const rows = await db
      .select({ id: issues.id, root: issues.boardThreadId })
      .from(issues)
      .where(inArray(issues.boardThreadId, replyRoots))
    for (const row of rows) if (row.root) issueByRoot.set(row.root, row.id)
  }
  const unknown: string[] = []
  for (const root of replyRoots) {
    if (issueByRoot.has(root) || taskRoots.has(root)) continue
    const cached = taskRootCache.get(root)
    if (cached) taskRoots.set(root, cached)
    else unknown.push(root)
  }
  await inBatches(unknown, ROOT_READS, async (root) => {
    try {
      const { message } = await gateway.thread(root, { limit: 1 })
      // A reply under a plain post isn't in a task.
      if (isTaskRoot(message)) taskRoots.set(root, rememberTaskRoot(message))
    } catch {
      // Gone, or out of the caller's reach: the entry keeps no task.
    }
  })

  const projectRows = await db.select({ id: projects.id, key: projects.key, channel: projects.boardChannel }).from(projects)
  const projectByChannel = new Map(projectRows.map((p) => [p.channel, p]))

  const claimedIssueOf = (raw: Raw): string | null => {
    const own = raw.message.labels[TASK_ISSUE_LABEL]
    if (own) return own
    const root = raw.message.re
    if (!root) return null
    return issueByRoot.get(root) ?? taskRoots.get(root)?.labels[TASK_ISSUE_LABEL] ?? null
  }
  const claimed = [...new Set(raws.flatMap((r) => claimedIssueOf(r) ?? []))]
  const issueRows = claimed.length
    ? await db
        .select({
          id: issues.id,
          number: issues.number,
          title: issues.title,
          projectId: issues.projectId,
          root: issues.boardThreadId,
        })
        .from(issues)
        .where(inArray(issues.id, claimed))
    : []
  const issueById = new Map(issueRows.map((row) => [row.id, row]))

  /** The entry's project (its channel's) and issue (only one of that project). */
  const placeOf = (raw: Raw) => {
    const projectRow = projectByChannel.get(raw.message.channel)
    const project: ActivityProject | null = projectRow ? { id: projectRow.id, key: projectRow.key } : null
    const issueId = claimedIssueOf(raw)
    const row = issueId ? issueById.get(issueId) : undefined
    let issue: ActivityIssue | null = null
    if (row && projectRow && row.projectId === projectRow.id) {
      issue = { id: row.id, key: issueKey(projectRow.key, row.number), title: row.title }
    } else if (issueId && !row && projectRow) {
      // Hard-deleted since: board's copy still says which issue it was.
      const root = raw.message.re ? taskRoots.get(raw.message.re) : undefined
      const key = raw.message.labels["bord.key"] ?? root?.labels["bord.key"]
      if (key?.startsWith(`${projectRow.key}-`)) issue = { id: issueId, key, title: null }
    }
    return { project, issue, row: issue && issue.title !== null ? row : undefined }
  }

  const places = raws.map((raw) => {
    const place = placeOf(raw)
    // An issue is created by its root and edited in its own thread; anything
    // else that says so is a message.
    let kind = raw.kind
    if (kind === "issue_created" && (!place.issue || (place.row && place.row.root !== raw.message.id))) kind = "message"
    if (kind === "issue_updated" && (!place.issue || (place.row && place.row.root !== raw.message.re))) kind = "message"
    return { ...raw, kind, ...place }
  })

  const updates = places.filter((p) => p.kind === "issue_updated" && p.issue)
  const diffs = updates.length
    ? await db
        .select({ messageId: eventLog.messageId, data: eventLog.data })
        .from(eventLog)
        .where(
          and(
            inArray(eventLog.issueId, [...new Set(updates.map((p) => p.issue!.id))]),
            inArray(eventLog.messageId, updates.map((p) => p.message.id))
          )
        )
    : []
  const diffOf = new Map(diffs.map((d) => [d.messageId!, d.data]))

  const actors = await resolveBoardActors(db, [
    ...actorIdsOf(raws.map((r) => r.message)),
    ...raws.flatMap((r) => eventActor(r.event) ?? []),
  ])
  // Board's own code (`board:client`, watchers) and events with no author are bord's.
  const who = (id: string | null | undefined): ActorRef | null => {
    if (!id || id.startsWith("board:")) return BORD_SYSTEM_ACTOR
    return actors.get(id) ?? null
  }

  const out: ActivityEntry[] = []
  for (const { kind, event, message, project, issue } of places) {
    const base = { id: event.cursor, at: event.createdAt, project, issue }
    switch (kind) {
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
        const task: ActivityTask | null = root && root.channel === message.channel ? { id: root.id, title: root.title } : null
        const inIssueThread = message.re !== null && issueByRoot.has(message.re) && issue !== null
        out.push({
          ...base,
          kind: "message",
          thread: task ? "task" : inIssueThread ? "issue" : "channel",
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
