import { users } from "@bord/db"
import { count, eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

/** The api with real auth (BORD_AUTH=better-auth): sign-up, sign-in, sessions, agent keys. */
let api: TestApi
const ORIGIN = "http://bord.test"
const created: string[] = []

beforeAll(async () => {
  api = await startApi({ auth: "better-auth", env: { BORD_AUTH_ALLOW_SIGNUP: "true" } })
})

afterAll(async () => {
  if (created.length) await api?.db.delete(users).where(inArray(users.username, created))
  await api?.stop()
})

/** The `name=value` pairs a response set, as a Cookie header. */
function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .join("; ")
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return api.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  })
}

async function signUp(username: string, password = "correct-horse-battery") {
  created.push(username.toLowerCase())
  return post("/api/auth/sign-up/email", {
    email: `${username.toLowerCase()}@bord.test`,
    name: `${username} Person`,
    username,
    password,
  })
}

function me(cookie: string, headers: Record<string, string> = {}) {
  return api.request("/api/v1/me", { headers: { cookie, ...headers } })
}

describe("better-auth", () => {
  it("reports its sign-in config", async () => {
    expect(await api.anonymous().auth.config()).toEqual({ provider: "better-auth", signUp: true })
  })

  it("signs up with a username, then that session is the person on our API", async () => {
    // The first person on an empty install becomes admin; everyone after is a member.
    const [{ n }] = (await api.db.select({ n: count() }).from(users)) as [{ n: number }]
    const response = await signUp("Dana")
    expect(response.status).toBe(200)
    const cookie = cookieOf(response)
    expect(cookie).toMatch(/bord\.session_token=/)

    const res = await me(cookie)
    expect(res.status).toBe(200)
    const body = await res.json()
    // Usernames are normalized to lowercase; better-auth's `name` is our displayName.
    expect(body).toMatchObject({
      actor: { kind: "user", username: "dana" },
      user: { username: "dana", displayName: "Dana Person", email: "dana@bord.test", role: n === 0 ? "admin" : "member" },
    })
  })

  it("signs in with username + password and signs out", async () => {
    await signUp("erin", "erin-password-1")
    const wrong = await post("/api/auth/sign-in/username", { username: "erin", password: "nope-nope-nope" })
    expect(wrong.status).toBe(401)

    const ok = await post("/api/auth/sign-in/username", { username: "ERIN", password: "erin-password-1" })
    expect(ok.status).toBe(200)
    const cookie = cookieOf(ok)
    expect((await me(cookie)).status).toBe(200)

    const out = await post("/api/auth/sign-out", {}, { cookie })
    expect(out.status).toBe(200)
    expect((await me(cookie)).status).toBe(401)
  })

  it("refuses sign-in from another site (login CSRF)", async () => {
    await signUp("frank", "frank-password-1")
    const body = { username: "frank", password: "frank-password-1" }
    expect((await post("/api/auth/sign-in/username", body, { origin: "https://evil.example" })).status).toBe(403)
    expect((await post("/api/auth/sign-in/username", body, { "sec-fetch-site": "cross-site" })).status).toBe(403)
    expect((await post("/api/auth/sign-in/username", body, { "sec-fetch-site": "same-origin" })).status).toBe(200)
  })

  it("refuses cookie-authenticated writes from another site (CSRF)", async () => {
    const cookie = cookieOf(await signUp("gina"))
    const create = (headers: Record<string, string>) =>
      api.request("/api/v1/agent-keys", {
        method: "POST",
        headers: { "content-type": "application/json", cookie, ...headers },
        body: JSON.stringify({ name: "exfil" }),
      })
    expect((await create({ origin: "https://evil.example" })).status).toBe(403)
    expect((await create({ origin: ORIGIN, "sec-fetch-site": "same-site" })).status).toBe(403)
    expect((await create({ origin: ORIGIN, "sec-fetch-site": "same-origin" })).status).toBe(201)
  })

  it("holds usernames to bord's rule and keeps them immutable", async () => {
    expect((await signUp("john.doe")).status).toBe(400)
    expect((await signUp("9lives")).status).toBe(400)
    const cookie = cookieOf(await signUp("Hank"))
    const update = await post("/api/auth/update-user", { username: "root", image: "https://evil.example/p.png" }, { cookie })
    expect(update.status).toBe(404)
    const [row] = await api.db.select().from(users).where(eq(users.username, "hank"))
    expect(row?.avatarUrl).toBeNull()
  })

  it("refuses sign-up without a username, and ignores a role in the body", async () => {
    const noUsername = await post("/api/auth/sign-up/email", {
      email: "nouser@bord.test",
      name: "No User",
      password: "correct-horse-battery",
    })
    expect(noUsername.status).toBe(400)

    created.push("mallory")
    const sneaky = await post("/api/auth/sign-up/email", {
      email: "mallory@bord.test",
      name: "Mallory",
      username: "mallory",
      password: "correct-horse-battery",
      role: "admin",
    })
    const [row] = await api.db.select().from(users).where(eq(users.username, "mallory"))
    // better-auth rejects input: false fields; either way nobody becomes admin.
    if (sneaky.status === 200) expect(row?.role).toBe("member")
    else expect(row).toBeUndefined()
  })

  it("answers 401 without a session, and rejects the mock x-bord-user header", async () => {
    expect((await api.request("/api/v1/me")).status).toBe(401)
    const ronin = await api.user("ronin", "admin")
    const res = await api.request("/api/v1/me", { headers: { "x-bord-user": ronin.username } })
    expect(res.status).toBe(401)
  })

  it("still authenticates agents by key", async () => {
    const ronin = await api.user("ronin", "admin")
    const key = await api.agentKey(ronin, "claude")
    expect(await api.asAgent(key).me()).toMatchObject({ actor: { kind: "agent", displayName: "claude via ronin" } })
  })
})

describe("better-auth with sign-up closed", () => {
  let closed: TestApi
  beforeAll(async () => {
    closed = await startApi({ auth: "better-auth", env: { BORD_AUTH_ALLOW_SIGNUP: "false" } })
  })
  afterAll(async () => {
    await closed?.stop()
  })

  it("says so and refuses new accounts", async () => {
    expect(await closed.anonymous().auth.config()).toEqual({ provider: "better-auth", signUp: false })
    const res = await closed.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email: "zed@bord.test", name: "Zed", username: "zed", password: "correct-horse-battery" }),
    })
    expect(res.status).toBeGreaterThanOrEqual(400)
    const [row] = await closed.db.select().from(users).where(eq(users.username, "zed"))
    expect(row).toBeUndefined()
  })
})
