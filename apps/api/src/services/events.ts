import type { BordEventType } from "@bord/contracts"
import { eventLog, type Db, type Tx } from "@bord/db"
import type { Actor } from "../auth/types.ts"
import { actorColumns } from "./actors.ts"

/**
 * Appends to the event_log outbox, in the caller's transaction. The SSE route
 * (`GET /api/v1/events`) and the worker's webhook delivery read from it.
 */
export async function appendEvent(
  db: Db | Tx,
  event: {
    type: BordEventType
    actor: Actor | null
    projectId?: string | null
    issueId?: string | null
    messageId?: string | null
    userId?: string | null
  }
) {
  const who = event.actor ? actorColumns(event.actor) : null
  await db.insert(eventLog).values({
    type: event.type,
    actorUserId: who?.userId ?? null,
    actorAgentName: who?.agentName ?? null,
    projectId: event.projectId ?? null,
    issueId: event.issueId ?? null,
    messageId: event.messageId ?? null,
    userId: event.userId ?? null,
  })
}
