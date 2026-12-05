/**
 * bord worker: inbox fan-out, webhook delivery, derived state for task changes
 * made on board directly, and board timer reconciliation. See worker.ts.
 *
 * It runs its own board instance on the same database (a Postgres board is
 * shared by every instance that points at it) and acts on board as board's own
 * code, for system reads and notes only.
 */
import { createDb } from "@bord/db"
import { createBoardService } from "../../api/src/board/index.ts"
import { loadConfig } from "../../api/src/config.ts"
import { createWorker } from "./worker.ts"

const config = loadConfig()
const { db, close: closeDb } = createDb(config.databaseUrl, { max: 4 })
const board = createBoardService(config, db)
const worker = createWorker({ db, team: board.team }, { boardWait: 20 })

let stopping = false
const loops: Promise<void>[] = []

/** Runs `pass` every `everyMs` until shutdown, logging (not dying on) failures. */
function every(name: string, everyMs: number, pass: () => Promise<unknown>) {
  loops.push(
    (async () => {
      while (!stopping) {
        try {
          await pass()
        } catch (error) {
          console.error(`[worker] ${name} failed:`, error)
        }
        await sleep(everyMs)
      }
    })()
  )
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })

await worker.start()
const lapsed = await worker.reconcile()
console.log(`bord worker started (board: ${config.boardUrl}); ${lapsed} lapsed lease(s) reconciled`)

every("events", 500, () => worker.processEvents())
every("webhooks", 1_000, () => worker.deliverWebhooks())
// Long-polls board's feed (up to 20s per pass).
every("board", 250, () => worker.watchBoard())
every("leases", 60_000, () => worker.reconcile())

async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`worker stopping (${signal})`)
  // A long-poll may be in flight; don't wait for it.
  await Promise.race([Promise.all(loops), sleep(1_500)])
  await board.close().catch(() => {})
  await closeDb().catch(() => {})
  process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
