import type { Me, User } from "@bord/contracts"
import { type UserRow, users } from "@bord/db"
import { asc } from "drizzle-orm"
import { deleteCookie, setCookie } from "hono/cookie"
import { DEV_USER_COOKIE, MockAuthProvider } from "../auth/mock.ts"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import { ApiError, forbidden, notFound } from "../http/errors.ts"
import type { Handlers } from "../http/router.ts"
import { actorRefOf } from "../services/actors.ts"
import { createPerson, resetPassword, updatePerson } from "../services/people.ts"
import { findUser } from "../services/users.ts"

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    email: row.email,
    role: row.role,
    avatarUrl: row.avatarUrl,
    deactivatedAt: row.deactivatedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }
}

export function toMe(actor: Actor): Me {
  return {
    actor: actorRefOf(actor),
    user: toUser(actorUser(actor)),
    projectScope: actor.kind === "agent" ? actor.projectScope : null,
  }
}

function mockAuth(auth: unknown): MockAuthProvider {
  if (!(auth instanceof MockAuthProvider)) throw new ApiError("not_found", "dev login exists only with BORD_AUTH=mock")
  return auth
}

export const identityHandlers = {
  async authConfig({ deps }) {
    return { provider: deps.auth.name, signUp: deps.auth.signUp }
  },

  async me({ actor }) {
    return toMe(actor)
  },

  async devLogin({ deps, body, c }) {
    mockAuth(deps.auth)
    const user = await findUser(deps.db, body.user)
    if (!user) throw notFound(`user ${body.user}`)
    if (user.deactivatedAt) throw forbidden("this account is deactivated")
    setCookie(c, DEV_USER_COOKIE, user.id, { path: "/", httpOnly: true, sameSite: "Lax", maxAge: 60 * 60 * 24 * 30 })
    return toMe({ kind: "user", user })
  },

  async devLogout({ deps, c }) {
    mockAuth(deps.auth)
    deleteCookie(c, DEV_USER_COOKIE, { path: "/" })
    return { ok: true as const }
  },

  async listUsers({ deps }) {
    const rows = await deps.db.select().from(users).orderBy(asc(users.username))
    return { items: rows.map(toUser), nextCursor: null }
  },

  async getUser({ deps, params }) {
    const user = await findUser(deps.db, params.user)
    if (!user) throw notFound(`user ${params.user}`)
    return toUser(user)
  },

  async createUser({ deps, body }) {
    const { user, password } = await createPerson(deps.db, body)
    return { user: toUser(user), password }
  },

  async updateUser({ deps, actor, params, body }) {
    const user = await findUser(deps.db, params.user)
    if (!user) throw notFound(`user ${params.user}`)
    return toUser(await updatePerson(deps.db, actor, params.user, body))
  },

  async resetUserPassword({ deps, params }) {
    const user = await findUser(deps.db, params.user)
    if (!user) throw notFound(`user ${params.user}`)
    const reset = await resetPassword(deps.db, user.id)
    return { user: toUser(reset.user), password: reset.password }
  },
} satisfies Handlers
