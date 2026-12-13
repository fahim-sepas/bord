import { projects, type Db } from "@bord/db"
import { board } from "@vercel/board"
import { postgres, type PostgresBackend } from "@vercel/board/backend-postgres"
import { eq } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { Config } from "../config.ts"
import { s3BlobStore } from "./blob-s3.ts"
import { BoardGateway } from "./gateway.ts"
import { BoardIdentity } from "./identity.ts"
import { bordLabelGuard, guardBoardRequest } from "./label-guard.ts"

export const BOARD_BASE_PATH = "/api/board"

export type BoardService = ReturnType<typeof createBoardService>

/**
 * `@vercel/board` as a library: one board on our Postgres (its tables in
 * `public`), attachments in S3/MinIO, identities from our AuthProvider.
 */
export function createBoardService(config: Config, db: Db) {
  const backend: PostgresBackend = postgres({
    connectionString: config.databaseUrl,
    blob: s3BlobStore(config.s3),
    autoMigrate: config.boardAutoMigrate,
    max: 5,
  })
  const identity = new BoardIdentity()
  const team = board({
    backend,
    authenticate: identity.authenticate,
    url: config.boardUrl,
    basePath: BOARD_BASE_PATH,
    middleware: [bordLabelGuard],
  })

  // A project's channel never changes (the key is permanent), so cache it.
  const channels = new Map<string, string>()
  async function scopeOf(actor: Actor): Promise<string | null> {
    if (actor.kind !== "agent" || !actor.projectScope) return null
    const cached = channels.get(actor.projectScope)
    if (cached) return cached
    const [row] = await db
      .select({ channel: projects.boardChannel })
      .from(projects)
      .where(eq(projects.id, actor.projectScope))
    // A scoped key whose project is gone may touch nothing.
    const channel = row?.channel ?? "bord-no-access"
    channels.set(actor.projectScope, channel)
    return channel
  }

  const gateway = new BoardGateway({ team, identity, url: config.boardUrl, scopeOf })

  /** Serves `/api/board/*`: rewrites the request to act as `actor`, then hands it to board. */
  async function serve(request: Request, actor: Actor | null): Promise<Response> {
    // Only the routes people and `vb` need, never a `bord.*` label, and bord's
    // agent/admin/immutability rules hold on direct board writes too.
    const refused = await guardBoardRequest(request, BOARD_BASE_PATH, actor, team)
    if (refused) return refused
    const headers = identity.headersFor(actor, actor ? await scopeOf(actor) : null, request.headers)
    const hasBody = request.method !== "GET" && request.method !== "HEAD"
    return team.fetch(
      new Request(request.url, {
        method: request.method,
        headers,
        signal: request.signal,
        ...(hasBody ? { body: request.body, duplex: "half" } : {}),
      } as RequestInit)
    )
  }

  return {
    team,
    backend,
    gateway,
    serve,
    /** Stops board's in-process timers and ends its pool. */
    close: () => backend.close(),
  }
}
