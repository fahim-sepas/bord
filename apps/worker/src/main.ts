/**
 * bord worker: inbox fan-out, webhook delivery, and lease expiry. See worker.ts.
 */
import { createDb, requireNativeSchema } from "@bord/db"
import { loadConfig } from "../../api/src/config.ts"
import { createWorker } from "./worker.ts"

const config = loadConfig()
const { db, close: closeDb } = createDb(config.databaseUrl, { max: 4 })
await requireNativeSchema(db)
const worker = createWorker({ db })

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
console.log(`bord worker started; ${lapsed} lapsed lease(s) expired`)

every("events", 500, () => worker.processEvents())
every("webhooks", 1_000, () => worker.deliverWebhooks())
every("leases", 60_000, () => worker.reconcile())

async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`worker stopping (${signal})`)
  await Promise.race([Promise.all(loops), sleep(1_500)])
  await closeDb().catch(() => {})
  process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
