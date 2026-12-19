import { Username } from "@bord/contracts"
import { accounts, type Db, sessions, users, uuidv7, verifications } from "@bord/db"
import { betterAuth } from "better-auth"
import { drizzleAdapter } from "better-auth/adapters/drizzle"
import { APIError, createAuthMiddleware } from "better-auth/api"
import { username } from "better-auth/plugins/username"
import { count, eq } from "drizzle-orm"
import { appUrl, type Config } from "../config.ts"
import { ApiError } from "../http/errors.ts"
import { authenticateAgentKey } from "./agent-keys.ts"
import { DEV_USER_HEADER } from "./mock.ts"
import type { Actor, AuthProvider } from "./types.ts"

/** Dev-only fallback so `pnpm dev` works without a secret; refused in production. */
const DEV_SECRET = "bord-dev-secret-not-for-production-7f3a9c1e5b2d8f4a6c0e"

export const AUTH_BASE_PATH = "/api/auth"

/**
 * better-auth, configured for bord. People sign in with **username + password**
 * (the username plugin over email-and-password). Its `user` model is our
 * `bord.users` table, so a person is the same row everywhere (issues, agent
 * keys, actor identity).
 *
 * LDAP later: add a plugin with a `/sign-in/ldap` endpoint that binds against
 * the directory, upserts the `users` row (role from LDAP groups) plus an
 * `accounts` row with `provider_id = 'ldap'`, and creates a session through
 * `ctx.context.internalAdapter`. Nothing outside this file changes.
 */
export function createBetterAuth(config: Config, db: Db) {
  const production = process.env.NODE_ENV === "production"
  const { secret, trustedOrigins, allowSignUp, clientIpHeader } = config.betterAuth
  if (production && !secret) throw new Error("BETTER_AUTH_SECRET is not set (generate one: openssl rand -base64 32)")

  return betterAuth({
    appName: "bord",
    baseURL: appUrl(config),
    basePath: AUTH_BASE_PATH,
    secret: secret ?? DEV_SECRET,
    trustedOrigins,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: { user: users, session: sessions, account: accounts, verification: verifications },
    }),
    user: {
      // better-auth's names → our columns (drizzle property names).
      fields: { name: "displayName", image: "avatarUrl" },
      additionalFields: {
        // Ours to manage (admins, the first person); never settable by sign-up.
        role: { type: "string", required: false, defaultValue: "member", input: false },
      },
    },
    emailAndPassword: {
      enabled: true,
      disableSignUp: !allowSignUp,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
    },
    // Profile edits go through our own API (none yet); better-auth's would let
    // people rename themselves (their public handle) or set any avatar URL.
    disabledPaths: ["/update-user"],
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // slide the expiry at most once a day
    },
    advanced: {
      cookiePrefix: "bord",
      database: { generateId: () => uuidv7() },
      // The web's /api proxy forwards no client IP, so the reverse proxy in
      // front must set this header (overwriting any client value). Without it
      // every client shares one rate-limit bucket.
      ipAddress: { ipAddressHeaders: [clientIpHeader] },
    },
    plugins: [
      username({
        // One name: `users.username` is what @mentions, public handles and agent
        // owners ("claude via ronin") use. Lowercased, then held to the
        // contract's rule so every user stays a valid `User`.
        displayUsername: false,
        immutableUsername: true,
        minUsernameLength: 1,
        maxUsernameLength: 32,
        usernameValidator: (name) => Username.safeParse(name).success,
        validationOrder: { username: "post-normalization" },
      }),
    ],
    hooks: {
      // Login CSRF: better-auth checks Fetch Metadata on /sign-in/email but not
      // on the username plugin's /sign-in/username, so refuse cross-site
      // sign-in and sign-up ourselves (no cookie yet, so its origin check skips).
      before: createAuthMiddleware(async (ctx) => {
        if (!/^\/sign-(in|up)\//.test(ctx.path)) return
        const headers = ctx.request?.headers
        if (!headers) return
        const origin = headers.get("origin")
        const crossSite = headers.get("sec-fetch-site") === "cross-site"
        if (crossSite || (origin && !ctx.context.isTrustedOrigin(origin))) {
          throw new APIError("FORBIDDEN", { message: "Sign in from the bord app itself" })
        }
      }),
    },
    databaseHooks: {
      user: {
        create: {
          async before(user) {
            const name = (user as { username?: unknown }).username
            if (typeof name !== "string" || name === "") {
              throw new APIError("BAD_REQUEST", { message: "A username is required" })
            }
            // The first person on a fresh install runs it.
            const [row] = await db.select({ n: count() }).from(users)
            if (row?.n === 0) return { data: { ...user, role: "admin" } }
          },
        },
      },
      session: {
        create: {
          // A deactivated person has no session: refuse sign-in itself, not
          // just our own authenticate() (which also checks the row).
          async before(session) {
            const [row] = await db
              .select({ deactivatedAt: users.deactivatedAt })
              .from(users)
              .where(eq(users.id, session.userId))
            if (row?.deactivatedAt) throw new APIError("FORBIDDEN", { message: "This account is deactivated" })
          },
        },
      },
    },
  })
}

export type BetterAuth = ReturnType<typeof createBetterAuth>

/**
 * Production auth (BORD_AUTH=better-auth, the default). Precedence:
 * 1. `Authorization: Bearer <agent key>` → the agent, acting via its owner.
 * 2. better-auth's session cookie → that person.
 * `x-bord-user` is rejected outright so a dev habit can't silently fail open.
 */
export class BetterAuthProvider implements AuthProvider {
  readonly name = "better-auth" as const
  readonly auth: BetterAuth
  readonly signUp: boolean
  readonly #db: Db

  constructor(config: Config, db: Db) {
    this.auth = createBetterAuth(config, db)
    this.signUp = config.betterAuth.allowSignUp
    this.#db = db
  }

  handler(request: Request): Promise<Response> {
    return this.auth.handler(request)
  }

  async authenticate(request: Request): Promise<Actor | null> {
    const agent = await authenticateAgentKey(this.#db, request)
    if (agent) return agent
    if (request.headers.has(DEV_USER_HEADER)) {
      throw new ApiError("unauthorized", `${DEV_USER_HEADER} works only with BORD_AUTH=mock; sign in or use an agent key`)
    }
    // Read-only here: the session's sliding refresh (and its Set-Cookie)
    // happens on /api/auth/get-session, which the web client calls.
    const session = await this.auth.api.getSession({
      headers: request.headers,
      query: { disableRefresh: true },
    })
    if (!session) return null
    const [user] = await this.#db.select().from(users).where(eq(users.id, session.user.id))
    if (!user || user.deactivatedAt) return null
    return { kind: "user", user }
  }
}
