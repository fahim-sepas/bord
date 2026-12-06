import type { Db } from "@bord/db"
import { ApiError } from "../http/errors.ts"
import { findUser } from "../services/users.ts"
import { authenticateAgentKey } from "./agent-keys.ts"
import type { Actor, AuthProvider } from "./types.ts"

export const DEV_USER_COOKIE = "bord_dev_user"
export const DEV_USER_HEADER = "x-bord-user"

/**
 * Dev/test auth (BORD_AUTH=mock; refused in production). Precedence:
 * 1. `Authorization: Bearer <agent key>` → the agent, acting via its owner.
 * 2. `x-bord-user: <user id or username>` → that person (scripts, curl, tests).
 * 3. Cookie `bord_dev_user=<user id>` → that person (web dev login).
 * There are no passwords: anyone who can reach the api can be anyone.
 */
export class MockAuthProvider implements AuthProvider {
  readonly name = "mock" as const
  readonly signUp = false
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  async authenticate(request: Request): Promise<Actor | null> {
    const agent = await authenticateAgentKey(this.#db, request)
    if (agent) return agent
    const header = request.headers.get(DEV_USER_HEADER)
    if (header) return this.#person(header, DEV_USER_HEADER)
    const cookie = readCookie(request.headers.get("cookie"), DEV_USER_COOKIE)
    if (cookie) return this.#person(cookie, `cookie ${DEV_USER_COOKIE}`)
    return null
  }

  async #person(idOrUsername: string, source: string): Promise<Actor> {
    const user = await findUser(this.#db, idOrUsername)
    if (!user) throw new ApiError("unauthorized", `${source} names no user: ${idOrUsername}`)
    if (user.deactivatedAt) throw new ApiError("unauthorized", "this account is deactivated")
    return { kind: "user", user }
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
