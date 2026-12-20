import { type FieldChange, type ParsedQuery, TaskState, type TimelineEntry } from "@bord/contracts"
import { type ActivityRow, type Db, activity } from "@bord/db"
import { and, asc, desc, eq, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { badRequest } from "../http/errors.ts"
import { firstLine } from "./comments.ts"
import { findIssue } from "./issues.ts"
import { decodeCursorRecord } from "./page-cursor.ts"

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

export { firstLine }

type TimelineOrder = "asc" | "desc"

/**
 * The issue's timeline: its immutable history entries (creation, edits with
 * diffs, native task events) and its comments. Task-thread replies stay in
 * their task and aren't issue timeline comments. Paging is a keyset read over
 * the issue's indexed history positions: `asc` (default) walks oldest first,
 * while `desc` returns the newest page newest first and seeks below the
 * cursor position.
 */
export async function getTimeline(deps: { db: Db }, actor: Actor, ref: string, query: ParsedQuery<"getTimeline">) {
  const { issue } = await findIssue(deps.db, actor, ref)
  const limit = query.limit ?? 100
  const order: TimelineOrder = query.order ?? "asc"
  const cursor = decodeCursor(query.cursor, issue.id, order)
  const where = [
    eq(activity.issueId, issue.id),
    // A message in the issue's own thread only; task-thread replies have issueId too.
    sql`(${activity.entry}->>'kind' <> 'message' OR ${activity.entry}->>'thread' = 'issue')`,
  ]
  if (cursor !== undefined) {
    where.push(order === "asc" ? sql`${activity.position} > ${cursor}` : sql`${activity.position} < ${cursor}`)
  }
  const rows = await deps.db
    .select()
    .from(activity)
    .where(and(...where))
    .orderBy(order === "asc" ? asc(activity.position) : desc(activity.position))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const items = page.flatMap((row) => {
    const item = toTimelineEntry(row)
    return item ? [item] : []
  })
  return {
    items,
    nextCursor: rows.length > limit ? encodeCursor(issue.id, order, page.at(-1)!.position) : null,
  }
}

function toTimelineEntry(row: ActivityRow): TimelineEntry | null {
  const entry = row.entry
  switch (entry.kind) {
    case "issue_created":
      return { kind: "issue_created", id: entry.id, at: entry.at, actor: entry.actor }
    case "issue_updated":
      return {
        kind: "issue_updated",
        id: entry.id,
        at: entry.at,
        actor: entry.actor,
        changes: entry.changes,
        note: entry.note ?? null,
      }
    case "message":
      if (entry.thread !== "issue") return null
      return {
        kind: "comment",
        id: entry.message.id,
        at: entry.message.createdAt,
        comment: entry.message,
      }
    case "task_event": {
      const meta = TASK_EVENTS[entry.event]
      const parsed = TaskState.safeParse(entry.state ?? meta?.state ?? "ready")
      const title = firstLine(entry.task.title)
      const detail = entry.detail ?? null
      const verb = meta?.verb ?? entry.event
      return {
        kind: "task_event",
        id: entry.id,
        at: entry.at,
        actor: entry.actor,
        taskId: entry.task.id,
        state: parsed.success ? parsed.data : "ready",
        text: `${verb}${title ? ` "${title}"` : ""}${detail ? `: ${detail}` : ""}`,
      }
    }
  }
}

export function toFieldChanges(data: unknown): FieldChange[] {
  const changes = (data as { changes?: Record<string, { from: unknown; to: unknown }> } | null)?.changes ?? {}
  return Object.entries(changes).map(([field, { from, to }]) => ({ field, from, to }))
}

export function toNote(data: unknown): string | null {
  const note = (data as { note?: unknown } | null)?.note
  return typeof note === "string" && note.trim() !== "" ? note : null
}

function encodeCursor(issueId: string, order: TimelineOrder, position: number) {
  return Buffer.from(JSON.stringify({ v: 2, k: "timeline", issueId, order, p: position })).toString("base64url")
}

function decodeCursor(cursor: string | undefined, issueId: string, order: TimelineOrder): number | undefined {
  if (!cursor) return undefined
  const record = decodeCursorRecord(cursor)
  const keys = Object.keys(record)
  if (
    keys.length !== 5 ||
    !["v", "k", "issueId", "order", "p"].every((key) => Object.hasOwn(record, key)) ||
    record.v !== 2 ||
    record.k !== "timeline" ||
    record.issueId !== issueId ||
    record.order !== order ||
    typeof record.p !== "number" ||
    !Number.isSafeInteger(record.p) ||
    record.p < 0
  ) {
    throw badRequest("invalid cursor")
  }
  return record.p
}
