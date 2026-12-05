import { agentKeys, type Db, users } from "@bord/db"
import { and, eq, isNull } from "drizzle-orm"
import { ApiError } from "../http/errors.ts"
import { hashAgentKey } from "./agent-keys.ts"
import type { Actor, AuthProvider } from "./types.ts"

export const DEV_USER_COOKIE = "bord_dev_user"
export const DEV_USER_HEADER = "x-bord-user"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * MVP auth. Precedence:
 * 1. `Authorization: Bearer <agent key>` → the agent, acting via its owner.
 * 2. `x-bord-user: <user id or username>` → that person (scripts, curl).
 * 3. Cookie `bord_dev_user=<user id>` → that person (web dev login).
 * There are no passwords: anyone who can reach the api can be anyone. Dev only.
 */
export class MockAuthProvider implements AuthProvider {
  readonly name = "mock"
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  async authenticate(request: Request): Promise<Actor | null> {
    const authorization = request.headers.get("authorization")
    if (authorization) {
      const match = /^Bearer\s+(\S+)$/i.exec(authorization)
      if (!match) throw new ApiError("unauthorized", "Authorization must be `Bearer <agent key>`")
      return this.#agent(match[1]!)
    }
    const header = request.headers.get(DEV_USER_HEADER)
    if (header) return this.#person(header, DEV_USER_HEADER)
    const cookie = readCookie(request.headers.get("cookie"), DEV_USER_COOKIE)
    if (cookie) return this.#person(cookie, `cookie ${DEV_USER_COOKIE}`)
    return null
  }

  /** Looks a person up by id or username. Also used by the dev login route. */
  async findUser(idOrUsername: string) {
    const [user] = await this.#db
      .select()
      .from(users)
      .where(UUID.test(idOrUsername) ? eq(users.id, idOrUsername) : eq(users.username, idOrUsername))
    return user ?? null
  }

  async #person(idOrUsername: string, source: string): Promise<Actor> {
    const user = await this.findUser(idOrUsername)
    if (!user) throw new ApiError("unauthorized", `${source} names no user: ${idOrUsername}`)
    return { kind: "user", user }
  }

  async #agent(key: string): Promise<Actor> {
    const [row] = await this.#db
      .select({ key: agentKeys, owner: users })
      .from(agentKeys)
      .innerJoin(users, eq(agentKeys.ownerUserId, users.id))
      .where(and(eq(agentKeys.hashedKey, hashAgentKey(key)), isNull(agentKeys.revokedAt)))
    if (!row) throw new ApiError("unauthorized", "unknown or revoked agent key")
    // Best effort, at most once a minute per key.
    const stale = !row.key.lastUsedAt || Date.now() - row.key.lastUsedAt.getTime() > 60_000
    if (stale) {
      void this.#db
        .update(agentKeys)
        .set({ lastUsedAt: new Date() })
        .where(eq(agentKeys.id, row.key.id))
        .catch(() => {})
    }
    return {
      kind: "agent",
      agentKeyId: row.key.id,
      agentName: row.key.name,
      owner: row.owner,
      projectScope: row.key.projectId,
    }
  }
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=")
    if (k === name) return decodeURIComponent(v.join("="))
  }
  return null
}

