import {
  type ActorRef,
  BORD_SYSTEM_ACTOR,
  type FieldChange,
  type ParsedQuery,
  TASK_ISSUE_LABEL,
  TaskState,
  type TimelineEntry,
} from "@bord/contracts"
import { type Db, eventLog } from "@bord/db"
import type { BoardEventView, MessageView } from "@vercel/board"
import { and, eq, inArray } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { BoardActorClient } from "../board/gateway.ts"
import type { BoardService } from "../board/index.ts"
import { badRequest } from "../http/errors.ts"
import { resolveBoardActors } from "./actors.ts"
import { actorIdsOf, isComment, threadReplies, toComment } from "./comments.ts"
import { EVENT_LABEL, findIssue } from "./issues.ts"

/** Task events worth a timeline line, with the state each leaves the task in when the event doesn't say. */
export const TASK_EVENTS: Record<string, { verb: string; state?: TaskState }> = {
  "task.created": { verb: "created task" },
  "task.assigned": { verb: "assigned task" },
  "task.needs_changed": { verb: "changed what task waits for" },
  "task.ready": { verb: "task is ready", state: "ready" },
  "task.claimed": { verb: "claimed task", state: "claimed" },
  "task.released": { verb: "released task", state: "ready" },
  "task.expired": { verb: "lease ran out on task", state: "ready" },
  "task.completed": { verb: "completed task", state: "completed" },
  "task.failed": { verb: "failed task", state: "failed" },
  "task.blocked": { verb: "blocked task", state: "blocked" },
  "task.unblocked": { verb: "unblocked task" },
  "task.canceled": { verb: "canceled task", state: "canceled" },
  "task.reopened": { verb: "reopened task", state: "ready" },
}

/** How many board feed pages (≈200 events each) one timeline read may scan for task events. */
const MAX_FEED_PAGES = 500

/**
 * The issue's timeline, oldest first: its board thread (the root is
 * `issue_created`, our event messages are `issue_updated` with the diff from
 * event_log, every other reply a `comment`) merged with the events of its
 * task threads from board's feed. Edits are counted once: from the thread,
 * never from event_log alone.
 */
export async function getTimeline(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  ref: string,
  query: ParsedQuery<"getTimeline">
) {
  const { issue } = await findIssue(deps.db, actor, ref)
  const root = issue.boardThreadId
  if (!root) return { items: [], nextCursor: null }
  const gateway = deps.board.gateway.as(actor)

  const thread = await gateway.thread(root, { limit: 1 })
  const messages: MessageView[] = [thread.message]
  for await (const replies of threadReplies(gateway, root)) messages.push(...replies)
  const taskEvents = await issueTaskEvents(gateway, issue.id, root)

  const eventMessages = messages.filter((m) => EVENT_LABEL in m.labels && !m.deleted).map((m) => m.id)
  const diffs = eventMessages.length
    ? await deps.db
        .select({ messageId: eventLog.messageId, data: eventLog.data })
        .from(eventLog)
        .where(and(eq(eventLog.issueId, issue.id), inArray(eventLog.messageId, eventMessages)))
    : []
  const changeOf = new Map(diffs.map((d) => [d.messageId!, toFieldChanges(d.data)]))
  const noteOf = new Map(diffs.map((d) => [d.messageId!, toNote(d.data)]))

  const actors = await resolveBoardActors(deps.db, [
    ...actorIdsOf(messages),
    ...taskEvents.flatMap((e) => (eventActor(e) ? [eventActor(e)!] : [])),
  ])
  // Board's own code (`board:client`, `board:watch:*`) and events with no
  // author are bord's writes, not an unknown person.
  const who = (id: string | null | undefined): ActorRef | null => {
    if (!id || id.startsWith("board:")) return BORD_SYSTEM_ACTOR
    return actors.get(id) ?? null
  }

  const entries: (TimelineEntry & { order: number })[] = []
  for (const message of messages) {
    const order = Number(message.id)
    if (message.id === root) {
      entries.push({ kind: "issue_created", id: message.id, at: message.createdAt, actor: who(message.by.actor), order })
    } else if (EVENT_LABEL in message.labels) {
      if (message.deleted) continue
      entries.push({
        kind: "issue_updated",
        id: message.id,
        at: message.createdAt,
        actor: who(message.by.actor),
        changes: changeOf.get(message.id) ?? [],
        note: noteOf.get(message.id) ?? null,
        order,
      })
    } else if (isComment(message)) {
      entries.push({ kind: "comment", id: message.id, at: message.createdAt, comment: toComment(message, actors), order })
    }
  }
  for (const event of taskEvents) {
    const meta = TASK_EVENTS[event.type]!
    const taskId = (event.payload as { id: string }).id
    const parsed = TaskState.safeParse(event.message?.task?.state ?? meta.state)
    entries.push({
      kind: "task_event",
      id: event.cursor,
      at: event.createdAt,
      actor: who(eventActor(event)),
      taskId,
      state: parsed.success ? parsed.data : "ready",
      text: taskText(event, meta.verb),
      order: Number(event.cursor),
    })
  }
  // Board ids and cursors are positions in one log; order by time, then position.
  entries.sort((a, b) => a.at.localeCompare(b.at) || a.order - b.order)

  const limit = query.limit ?? 100
  const offset = decodeCursor(query.cursor)
  const page = entries.slice(offset, offset + limit).map(({ order: _, ...entry }) => entry as TimelineEntry)
  return { items: page, nextCursor: offset + limit < entries.length ? encodeCursor(offset + limit) : null }
}

/** The task events of an issue's tasks: board's feed, filtered by the tasks' `bord.issue` label. */
async function issueTaskEvents(gateway: BoardActorClient, issueId: string, root: string): Promise<BoardEventView[]> {
  const out: BoardEventView[] = []
  let after = root
  for (let page = 0; page < MAX_FEED_PAGES; page++) {
    const { events, cursor } = await gateway.events({ after, label: [`${TASK_ISSUE_LABEL}=${issueId}`] })
    for (const event of events) {
      if (!(event.type in TASK_EVENTS)) continue
      const id = (event.payload as { id?: unknown }).id
      // The issue thread's root carries the label too; it's never a task.
      if (typeof id !== "string" || id === root) continue
      out.push(event)
    }
    if (cursor === after) break
    after = cursor
  }
  return out
}

export function eventActor(event: BoardEventView): string | null {
  const by = (event.payload as { by?: { actor?: string } }).by
  return by?.actor ?? (event as { actor?: { id?: string } }).actor?.id ?? null
}

function taskText(event: BoardEventView, verb: string): string {
  const title = firstLine(event.message?.text ?? "")
  const payload = event.payload as { result?: string | null; reason?: string | null }
  const detail = payload.result ?? payload.reason ?? null
  return `${verb}${title ? ` "${title}"` : ""}${detail ? `: ${detail}` : ""}`
}

export function firstLine(text: string) {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

export function toFieldChanges(data: unknown): FieldChange[] {
  const changes = (data as { changes?: Record<string, { from: unknown; to: unknown }> } | null)?.changes ?? {}
  return Object.entries(changes).map(([field, { from, to }]) => ({ field, from, to }))
}

export function toNote(data: unknown): string | null {
  const note = (data as { note?: unknown } | null)?.note
  return typeof note === "string" && note.trim() !== "" ? note : null
}

function encodeCursor(offset: number) {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url")
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  try {
    const { o } = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { o: unknown }
    if (typeof o === "number" && Number.isInteger(o) && o >= 0) return o
  } catch {}
  throw badRequest("invalid cursor")
}
