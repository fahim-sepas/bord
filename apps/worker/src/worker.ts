/**
 * The worker's passes, each safe to run any number of times. `main.ts` runs
 * them on a loop; tests call them directly.
 *
 * - `processEvents`: the event log, from a persisted cursor per consumer:
 *   inbox fan-out (`inbox`) and webhook enqueueing (`webhooks`). Each event is
 *   handled and its cursor moved in one transaction, so each runs once.
 * - `deliverWebhooks`: attempts due deliveries (retries with backoff).
 * - `watchBoard`: board's feed, for task changes made outside our api.
 * - `reconcile`: board timers after a restart (see reconcile.ts).
 */
import type { Db, EventLogRow, Tx } from "@bord/db"
import type { Board } from "@vercel/board"
import { watchBoardOnce } from "./board-watch.ts"
import { readCursor, writeCursor } from "./cursors.ts"
import { headEventId, readEvents } from "./event-log.ts"
import { fanOut } from "./inbox.ts"
import { sweepLapsedLeases } from "./reconcile.ts"
import { type DeliveryOptions, deliverDue, enqueueDeliveries } from "./webhooks.ts"

export type WorkerOptions = {
  webhooks?: DeliveryOptions
  /** Board events younger than this wait a pass (default 2s). */
  boardSettleMs?: number
  /** Long-poll seconds for board's feed (default 0: answer at once). */
  boardWait?: number
}

const CONSUMERS: Record<string, (tx: Tx, event: EventLogRow) => Promise<unknown>> = {
  inbox: fanOut,
  webhooks: enqueueDeliveries,
}

export function createWorker(deps: { db: Db; team: Board }, options: WorkerOptions = {}) {
  const { db } = deps

  async function consume(name: string, handle: (tx: Tx, event: EventLogRow) => Promise<unknown>) {
    let cursor = await readCursor(db, name)
    if (cursor === null) {
      // Very first run: start at the head rather than replay history.
      cursor = String(await headEventId(db))
      await writeCursor(db, name, cursor)
    }
    let handled = 0
    for (;;) {
      const events = await readEvents(db, Number(cursor))
      if (!events.length) return handled
      for (const event of events) {
        await db.transaction(async (tx) => {
          await handle(tx, event)
          await writeCursor(tx, name, String(event.id))
        })
        cursor = String(event.id)
        handled++
      }
    }
  }

  return {
    /** Inbox fan-out and webhook enqueueing. */
    async processEvents() {
      let handled = 0
      for (const [name, handle] of Object.entries(CONSUMERS)) handled += await consume(name, handle)
      return handled
    },
    deliverWebhooks: () => deliverDue(db, options.webhooks),
    watchBoard: () => watchBoardOnce(deps, { settleMs: options.boardSettleMs, wait: options.boardWait }),
    reconcile: () => sweepLapsedLeases(deps),
    /** Makes sure every consumer has a cursor (at the head), so later events are all seen. */
    async start() {
      for (const name of Object.keys(CONSUMERS)) {
        if ((await readCursor(db, name)) === null) await writeCursor(db, name, String(await headEventId(db)))
      }
      await watchBoardOnce(deps, { settleMs: options.boardSettleMs, wait: 0 })
    },
  }
}
export type Worker = ReturnType<typeof createWorker>
