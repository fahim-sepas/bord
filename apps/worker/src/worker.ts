/**
 * The worker's passes, each safe to run any number of times. `main.ts` runs
 * them on a loop; tests call them directly.
 *
 * - `processEvents`: the event log, from a persisted cursor per consumer:
 *   inbox fan-out (`inbox`) and webhook enqueueing (`webhooks`). A pass locks
 *   the consumer's cursor row, reads one bounded batch, handles it and
 *   advances the cursor in the same transaction. Concurrent workers sharing a
 *   consumer therefore serialize instead of duplicating work or moving the
 *   cursor backward.
 * - `deliverWebhooks`: attempts due deliveries against the database clock
 *   (retries with backoff).
 * - `reconcile`: expires lapsed task leases through the api's task service.
 */
import { type Db, type EventLogRow, type Tx, workerCursors } from "@bord/db"
import { eq } from "drizzle-orm"
import { expireLeases } from "../../api/src/services/tasks.ts"
import { initCursor, readCursor, writeCursor } from "./cursors.ts"
import { headEventId, readEvents } from "./event-log.ts"
import { fanOut, flushInboxChanges, type InboxChange } from "./inbox.ts"
import { type DeliveryOptions, deliverDue, enqueueDeliveries } from "./webhooks.ts"

export type WorkerOptions = {
  webhooks?: DeliveryOptions
  /** Events one consumer handles per pass (default 200). */
  batchSize?: number
}

type Consumer = {
  handle: (tx: Tx, event: EventLogRow, changes: InboxChange[]) => Promise<unknown>
  flush?: (tx: Tx, changes: InboxChange[]) => Promise<void>
}

const CONSUMERS: Record<string, Consumer> = {
  inbox: { handle: fanOut, flush: flushInboxChanges },
  webhooks: { handle: (tx, event) => enqueueDeliveries(tx, event) },
}

export function createWorker(deps: { db: Db }, options: WorkerOptions = {}) {
  const { db } = deps
  const batchSize = options.batchSize ?? 200

  async function ensureCursor(name: string) {
    if ((await readCursor(db, name)) !== null) return
    // Very first run: start at the head rather than replay history.
    await initCursor(db, name, String(await headEventId(db)))
  }

  async function consume(name: string, consumer: Consumer) {
    await ensureCursor(name)
    return db.transaction(async (tx) => {
      const [cursor] = await tx.select().from(workerCursors).where(eq(workerCursors.name, name)).for("update")
      if (!cursor) throw new Error(`worker cursor ${name} disappeared`)
      const events = await readEvents(tx, Number(cursor.position), batchSize)
      if (!events.length) return 0
      const changes: InboxChange[] = []
      for (const event of events) {
        await consumer.handle(tx, event, changes)
      }
      await writeCursor(tx, name, String(events.at(-1)!.id))
      // Emit inbox.changed only after every inbox row in the batch (and its
      // issue/user FK locks) has been written, matching task updates' lock order.
      if (consumer.flush) await consumer.flush(tx, changes)
      return events.length
    })
  }

  return {
    /** Inbox fan-out and webhook enqueueing, one bounded batch per consumer. */
    async processEvents() {
      let handled = 0
      for (const [name, consumer] of Object.entries(CONSUMERS)) handled += await consume(name, consumer)
      return handled
    },
    deliverWebhooks: () => deliverDue(db, options.webhooks),
    reconcile: () => expireLeases(db),
    /** Makes sure every consumer has a cursor (at the head), so later events are all seen. */
    async start() {
      for (const name of Object.keys(CONSUMERS)) await ensureCursor(name)
    },
  }
}
export type Worker = ReturnType<typeof createWorker>
