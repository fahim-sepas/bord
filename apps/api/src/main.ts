import { serve } from "@hono/node-server"
import { createDb } from "@bord/db"
import { createApp } from "./app.ts"
import { createAuthProvider } from "./auth/index.ts"
import { createBoardService } from "./board/index.ts"
import { loadConfig } from "./config.ts"

const config = loadConfig()
const { db, close: closeDb } = createDb(config.databaseUrl)
const board = createBoardService(config, db)
const auth = createAuthProvider(config, db)
const app = createApp({ config, db, auth, board }, { log: true })

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`bord api on http://localhost:${info.port} (auth: ${auth.name}, board: ${config.boardUrl})`)
})

let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`${signal}: shutting down`)
  server.close()
  // Board's timers (lease expiry, schedules) run in this process and stop
  // here; the worker is to reconcile pending ones on startup (spec risk).
  await board.close().catch(() => {})
  await closeDb().catch(() => {})
  process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
