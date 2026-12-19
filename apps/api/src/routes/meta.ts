import { tasks } from "@bord/db"
import type { Handlers } from "../http/router.ts"

export const VERSION = "0.0.1"

export const metaHandlers = {
  async health({ deps }) {
    await deps.db.select({ id: tasks.id }).from(tasks).limit(1)
    return { ok: true, version: VERSION }
  },
} satisfies Handlers
