import { agentKeys, createDb, users, type UserRow } from "@bord/db"
import { createBordClient } from "@bord/sdk"
import { createApp } from "../src/app.ts"
import { generateAgentKey } from "../src/auth/agent-keys.ts"
import { createAuthProvider } from "../src/auth/index.ts"
import { loadConfig } from "../src/config.ts"

/**
 * The real api (Hono app on Postgres) against the test database,
 * driven in-process through the SDK: no port, no network. Mock auth by
 * default (`as(user)` sends x-bord-user); pass `auth: "better-auth"` to test
 * real sign-in.
 */
export async function startApi(options: { auth?: "mock" | "better-auth"; env?: Record<string, string> } = {}) {
  const config = loadConfig({
    ...process.env,
    DATABASE_URL: process.env.TEST_DATABASE_URL,
    BORD_AUTH: options.auth ?? "mock",
    BETTER_AUTH_URL: "http://bord.test",
    ...options.env,
  })
  const { db, close: closeDb } = createDb(config.databaseUrl, { max: 5 })
  const auth = createAuthProvider(config, db)
  const app = createApp({ config, db, auth })

  const fetch: typeof globalThis.fetch = (input, init) => Promise.resolve(app.fetch(new Request(input, init)))
  const base = "http://bord.test"

  return {
    app,
    db,
    /** An SDK client acting as a person. */
    as: (user: UserRow) => createBordClient({ baseUrl: base, userId: user.id, fetch }),
    /** An SDK client acting as an agent. */
    asAgent: (key: string) => createBordClient({ baseUrl: base, agentKey: key, fetch }),
    anonymous: () => createBordClient({ baseUrl: base, fetch }),
    /** Raw request to the app. */
    request: (path: string, init: RequestInit = {}) => app.fetch(new Request(base + path, init)),
    async user(username: string, role: "admin" | "member" = "member") {
      const [row] = await db
        .insert(users)
        .values({ username, displayName: username, email: `${username}@bord.test`, role })
        .onConflictDoUpdate({ target: users.username, set: { role } })
        .returning()
      return row!
    },
    async agentKey(owner: UserRow, name: string, projectId: string | null = null) {
      const { key, prefix, hashedKey } = generateAgentKey()
      await db.insert(agentKeys).values({ name, ownerUserId: owner.id, projectId, prefix, hashedKey })
      return key
    },
    async stop() {
      await closeDb()
    },
  }
}
export type TestApi = Awaited<ReturnType<typeof startApi>>
