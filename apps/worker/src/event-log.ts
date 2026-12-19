import type { ActorRef, BordEvent, BordEventData, BordEventType } from "@bord/contracts"
import { type Db, eventLog, type EventLogRow, type Tx, users } from "@bord/db"
import { asc, gt, inArray, sql } from "drizzle-orm"
import { actorRef } from "../../api/src/services/actors.ts"

/**
 * Events after `after`, in order. Event inserts take a shared transaction
 * advisory lock before allocating their ids (migration trigger), so a visible
 * id implies every smaller id has committed or rolled back: no gap wait.
 */
export async function readEvents(db: Db | Tx, after: number, limit = 200): Promise<EventLogRow[]> {
  return db.select().from(eventLog).where(gt(eventLog.id, after)).orderBy(asc(eventLog.id)).limit(limit)
}

/** The newest event id, or 0. */
export async function headEventId(db: Db | Tx): Promise<number> {
  const [row] = await db.select({ id: sql<number | null>`max(${eventLog.id})` }).from(eventLog)
  return Number(row?.id ?? 0)
}

/** `ActorRef`s for the events' actors, keyed `<userId>+<agent>`. */
export async function eventActors(db: Db | Tx, rows: EventLogRow[]): Promise<Map<string, ActorRef>> {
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
