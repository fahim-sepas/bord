import { serve } from "@hono/node-server"
import { createDb, requireNativeSchema, users } from "@bord/db"
import { and, eq, isNull } from "drizzle-orm"
import { createApp } from "./app.ts"
import { createAuthProvider } from "./auth/index.ts"
import { loadConfig } from "./config.ts"

const config = loadConfig()
const { db, close: closeDb } = createDb(config.databaseUrl)
await requireNativeSchema(db)
// Never let the first public visitor claim the admin role in production.
if (process.env.NODE_ENV === "production" && config.betterAuth.allowSignUp) {
  const [admin] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt)))
    .limit(1)
  if (!admin) throw new Error("Disable signup and create an admin before enabling production registration.")
}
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
