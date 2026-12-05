import type { ActorRef, BordEvent, BordEventData, BordEventType } from "@bord/contracts"
import { type Db, eventLog, type EventLogRow, users } from "@bord/db"
import { asc, gt, inArray, sql } from "drizzle-orm"
import { actorRef } from "../../api/src/services/actors.ts"

/**
 * How long a gap in event ids may stay open before we read past it. Ids come
 * from a sequence at insert time, so a row can commit after a later id is
 * already visible (a longer transaction). A gap older than this is a rolled
 * back insert, which never fills.
 */
export const GAP_GRACE_MS = 10_000

/** Events after `after`, in order, stopping before a gap that may still fill. */
export async function readEvents(db: Db, after: number, limit = 200, now = Date.now()): Promise<EventLogRow[]> {
  const rows = await db.select().from(eventLog).where(gt(eventLog.id, after)).orderBy(asc(eventLog.id)).limit(limit)
  const out: EventLogRow[] = []
  let expected = after + 1
  for (const row of rows) {
    if (row.id !== expected && now - row.at.getTime() < GAP_GRACE_MS) break
    out.push(row)
    expected = row.id + 1
  }
  return out
}

/** The newest event id, or 0. */
export async function headEventId(db: Db): Promise<number> {
  const [row] = await db.select({ id: sql<number | null>`max(${eventLog.id})` }).from(eventLog)
  return Number(row?.id ?? 0)
}

/** `ActorRef`s for the events' actors, keyed `<userId>+<agent>`. */
export async function eventActors(db: Db, rows: EventLogRow[]): Promise<Map<string, ActorRef>> {
  const ids = [...new Set(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])))]
  const found = ids.length ? await db.select().from(users).where(inArray(users.id, ids)) : []
  const byId = new Map(found.map((u) => [u.id, u]))
  const out = new Map<string, ActorRef>()
  for (const r of rows) {
    const user = r.actorUserId ? byId.get(r.actorUserId) : undefined
    if (user) out.set(actorKey(r), actorRef(user, r.actorAgentName ? { id: null, name: r.actorAgentName } : null))
  }
  return out
}

function actorKey(row: EventLogRow) {
  return `${row.actorUserId}+${row.actorAgentName ?? ""}`
}

/** The wire envelope (SSE and webhooks): `BordEvent` in contracts. */
export function toBordEvent(row: EventLogRow, actors: Map<string, ActorRef>): BordEvent {
  const data = row.data as BordEventData
  return {
    cursor: String(row.id),
    type: row.type as BordEventType,
    at: row.at.toISOString(),
    actor: actors.get(actorKey(row)) ?? null,
    projectId: row.projectId,
    issueId: row.issueId,
    messageId: row.messageId,
    userId: row.userId,
    ...(data && Object.keys(data).length ? { data } : {}),
  }
}
