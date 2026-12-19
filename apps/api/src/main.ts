import { serve } from "@hono/node-server"
import { createDb, requireNativeSchema } from "@bord/db"
import { createApp } from "./app.ts"
import { createAuthProvider } from "./auth/index.ts"
import { loadConfig } from "./config.ts"

const config = loadConfig()
const { db, close: closeDb } = createDb(config.databaseUrl)
await requireNativeSchema(db)
const auth = createAuthProvider(config, db)
const app = createApp({ config, db, auth }, { log: true })

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`bord api on http://localhost:${info.port} (auth: ${auth.name})`)
})

let stopping = false
async function shutdown(signal: string) {
  if (stopping) return
  stopping = true
  console.log(`${signal}: shutting down`)
  server.close()
  await closeDb().catch(() => {})
  process.exit(0)
}
process.on("SIGINT", () => void shutdown("SIGINT"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
