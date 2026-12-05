/**
 * Follows board's event feed for task changes made outside our api: on board
 * directly (`/api/board`, `vb`), and board's own (`task.expired`, `task.ready`).
 * For each it appends `task.changed` and re-derives the issue, exactly as the
 * api does after its own task operations.
 *
 * The api records the task message's board version on each `task.changed` it
 * appends; a board event at or below that version for that task was the api's
 * own and is skipped. Events younger than `settleMs` wait a pass, so the api's
 * transaction (which follows its board call) has landed first.
 */
import { parseBoardActorId, TASK_ISSUE_LABEL } from "@bord/contracts"
import { type Db, eventLog } from "@bord/db"
import type { Board, BoardEventView, EventsPage } from "@vercel/board"
import { and, eq, sql } from "drizzle-orm"
import { applyDerivedState, type DerivedTrigger, recordEvent } from "../../api/src/services/derived-state.ts"
import { effectiveState, systemBoard } from "../../api/src/services/tasks.ts"
import { readCursor, writeCursor } from "./cursors.ts"

const CURSOR = "board"
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Task events that change what a task is. `task.renewed` is bookkeeping. */
const TASK_EVENTS = new Set([
  "task.created",
  "task.assigned",
  "task.needs_changed",
  "task.ready",
  "task.claimed",
  "task.released",
  "task.expired",
  "task.completed",
  "task.failed",
  "task.blocked",
  "task.unblocked",
  "task.canceled",
  "task.reopened",
])

async function feed(team: Board, query: Record<string, string>): Promise<EventsPage> {
  const response = await team.request(`/events?${new URLSearchParams(query)}`)
  if (!response.ok) throw new Error(`board answered ${response.status} reading events`)
  return (await response.json()) as EventsPage
}

/** One pass over the feed. Returns how many task events it acted on. */
export async function watchBoardOnce(
  deps: { db: Db; team: Board },
  options: { settleMs?: number; wait?: number; now?: () => number } = {}
): Promise<number> {
  const settle = options.settleMs ?? 2_000
  const now = options.now ?? Date.now
  let cursor = await readCursor(deps.db, CURSOR)
  if (cursor === null) {
    // First run: start at the head. History is the api's to have handled.
    cursor = (await feed(deps.team, { last: "1" })).cursor
    await writeCursor(deps.db, CURSOR, cursor)
    return 0
  }
  const page = await feed(deps.team, { channel: "projects/", after: cursor, wait: String(options.wait ?? 0) })
  let acted = 0
  for (const event of page.events) {
    if (now() - Date.parse(event.createdAt) < settle) return acted
    if (TASK_EVENTS.has(event.type) && (await handleTaskEvent(deps, event))) acted++
    await writeCursor(deps.db, CURSOR, event.cursor)
  }
  // Nothing matched past the last event: keep up with the feed's end.
  if (!page.events.length && page.cursor !== cursor) await writeCursor(deps.db, CURSOR, page.cursor)
  return acted
}

async function handleTaskEvent(deps: { db: Db; team: Board }, event: BoardEventView): Promise<boolean> {
  const message = event.message
  const issueId = message?.labels[TASK_ISSUE_LABEL]
  if (!message?.task || !issueId || !UUID.test(issueId)) return false
  const version = Number(event.cursor)
  const [seen] = await deps.db
    .select({ id: eventLog.id })
    .from(eventLog)
    .where(
      and(
        eq(eventLog.type, "task.changed"),
        eq(eventLog.messageId, message.id),
        sql`(${eventLog.data}->>'boardVersion')::bigint >= ${version}`
      )
    )
    .limit(1)
  if (seen) return false

  const [issue] = await deps.db.execute<{ project_id: string }>(
    sql`select project_id from bord.issues where id = ${issueId}`
  )
  if (!issue) return false
  const payload = event.payload as { by?: { actor?: string } }
  const parsed = payload.by?.actor ? parseBoardActorId(payload.by.actor) : null
  await recordEvent(deps.db, {
    type: "task.changed",
    actorColumns: parsed ? { userId: parsed.userId, agentName: parsed.agentName } : null,
    projectId: issue.project_id,
    issueId,
    messageId: message.id,
    data: { taskId: message.id, taskState: effectiveState(message), boardEvent: event.type, boardVersion: version },
  })
  const trigger: DerivedTrigger = {
    claimed: event.type === "task.claimed",
    completed: event.type === "task.completed",
  }
  await applyDerivedState({ db: deps.db, board: systemBoard(deps.team) }, issueId, trigger)
  return true
}
