import type { s3BlobStore } from "./blob-s3.ts"
import type { Db } from "@bord/db"
import type { Actor, AuthProvider } from "./auth/types.ts"
import type { Config } from "./config.ts"

/** What handlers and services get. Built once in main.ts (or a test). */
export type Deps = {
  config: Config
  db: Db
  auth: AuthProvider
  blobs: ReturnType<typeof s3BlobStore>
}

/** Hono context variables. */
export type AppEnv = {
  Variables: {
    deps: Deps
    /** Resolved once per request by the auth middleware. */
    actor: Actor | null
  }
}
