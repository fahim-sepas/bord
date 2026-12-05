import type { Db } from "@bord/db"
import type { Actor, AuthProvider } from "./auth/types.ts"
import type { BoardService } from "./board/index.ts"
import type { Config } from "./config.ts"

/** What handlers and services get. Built once in main.ts (or a test). */
export type Deps = {
  config: Config
  db: Db
  auth: AuthProvider
  board: BoardService
}

/** Hono context variables. */
export type AppEnv = {
  Variables: {
    deps: Deps
    /** Resolved once per request by the auth middleware. */
    actor: Actor | null
  }
}
