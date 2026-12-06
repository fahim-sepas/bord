import { accounts, agentKeys, sessions, users } from "@bord/db"
import { and, eq, inArray, isNull, ne } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { eventStream } from "../src/services/events.ts"
import { startApi, type TestApi } from "./harness.ts"

/** Admin people routes: create/update/reset, the last-admin guard, deactivation. */
let api: TestApi
let admin: Awaited<ReturnType<TestApi["user"]>>
let member: Awaited<ReturnType<TestApi["user"]>>
const usernames: string[] = []
/** Admins this file demoted to start from a known state; restored afterwards. */
let demoted: string[] = []

function track(username: string) {
  usernames.push(username)
  return username
}

async function rowOf(username: string) {
  const [row] = await api.db.select().from(users).where(eq(users.username, username))
  return row!
}

async function create(username: string, role: "admin" | "member" = "member") {
  const result = await api.as(admin).users.create({
    username,
    displayName: `${username} Person`,
    email: `${username}@bord.test`,
    role,
  })
  track(username)
  return result
}

beforeAll(async () => {
  api = await startApi()
  // The last-admin guard counts every active admin in the install. Start from
  // one known admin so these tests don't depend on what other files left.
  demoted = (
    await api.db
      .update(users)
      .set({ role: "member" })
      .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt)))
      .returning({ id: users.id })
  ).map((row) => row.id)
  admin = await api.user(track("peopleadmin"), "admin")
  member = await api.user(track("peoplemember"))
})

afterAll(async () => {
  if (demoted.length) await api?.db.update(users).set({ role: "admin" }).where(inArray(users.id, demoted))
  if (usernames.length) await api?.db.delete(users).where(inArray(users.username, usernames))
  await api?.stop()
})

describe("admin people", () => {
  it("creates a person with a one-time password and a credential account", async () => {
    const username = track("pnewperson")
    const created = await api.as(admin).users.create({
      username,
      displayName: "New Person",
      email: `${username}@bord.test`,
    })
    expect(created).toMatchObject({
      user: {
        username,
        displayName: "New Person",
        email: `${username}@bord.test`,
        role: "member",
        deactivatedAt: null,
      },
    })
    expect(created.password.length).toBeGreaterThanOrEqual(8)

    const row = await rowOf(username)
    expect(row.id).toBe(created.user.id)
    const [account] = await api.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.userId, row.id), eq(accounts.providerId, "credential")))
    expect(account?.accountId).toBe(row.id)
    expect(account?.password).toBeTruthy()
  })

  it("takes admin access for all three routes, and refuses members", async () => {
    const username = track("pforbidden")
    await expect(
      api.as(member).users.create({ username, displayName: "Nope", email: `${username}@bord.test` })
    ).rejects.toMatchObject({ status: 403 })
    await expect(api.as(member).users.update(admin.username, { displayName: "Nope" })).rejects.toMatchObject({
      status: 403,
    })
    await expect(api.as(member).users.resetPassword(admin.username)).rejects.toMatchObject({ status: 403 })
  })

  it("answers 409 for a taken username or email", async () => {
    const first = track("pduplicate")
    await create(first)
    await expect(
      api.as(admin).users.create({ username: first, displayName: "Again", email: "pduplicate-other@bord.test" })
    ).rejects.toMatchObject({ status: 409, code: "conflict" })
    await expect(
      api.as(admin).users.create({ username: "pduplicate-other", displayName: "Again", email: `${first}@bord.test` })
    ).rejects.toMatchObject({ status: 409, code: "conflict" })
  })

  it("changes a role both ways", async () => {
    const username = track("prolechange")
    await create(username)
    expect((await api.as(admin).users.update(username, { role: "admin" })).role).toBe("admin")
    expect((await api.as(admin).users.update(username, { role: "member" })).role).toBe("member")
  })

  it("never demotes the last active admin, including themselves", async () => {
    await expect(api.as(admin).users.update(admin.username, { role: "member" })).rejects.toMatchObject({
      status: 409,
      code: "conflict",
    })
    await expect(api.as(admin).users.update(admin.id, { role: "member" })).rejects.toMatchObject({ status: 409 })
    expect((await rowOf(admin.username)).role).toBe("admin")
  })

  it("refuses deactivating yourself, but deactivates and reactivates another admin", async () => {
    await expect(api.as(admin).users.update(admin.username, { deactivated: true })).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
    })
    expect((await rowOf(admin.username)).deactivatedAt).toBeNull()

    const username = track("potheradmin")
    const created = await create(username, "admin")
    const deactivated = await api.as(admin).users.update(username, { deactivated: true })
    expect(deactivated.deactivatedAt).not.toBeNull()
    const restored = await api.as(admin).users.update(username, { deactivated: false })
    expect(restored.deactivatedAt).toBeNull()
    expect(restored.id).toBe(created.user.id)
  })

  it("locks a deactivated person and their agent keys out, until reactivated", async () => {
    const username = track("pdeactivated")
    const created = await create(username)
    const row = await rowOf(username)
    const key = await api.agentKey(row, "claude")

    expect(await api.asAgent(key).me()).toMatchObject({ user: { username } })
    const deactivated = await api.as(admin).users.update(username, { deactivated: true })
    expect(deactivated.deactivatedAt).not.toBeNull()

    await expect(api.as(row).me()).rejects.toMatchObject({ status: 401 })
    await expect(api.asAgent(key).me()).rejects.toMatchObject({ status: 401 })
    const devLogin = await api.request("/api/v1/dev/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: username }),
    })
    expect(devLogin.status).toBe(403)

    await api.as(admin).users.update(username, { deactivated: false })
    expect((await api.as(row).me()).user.username).toBe(username)
    expect((await api.asAgent(key).me()).user.username).toBe(username)
    expect(created.user.deactivatedAt).toBeNull()
  })

  it("resets a password, replacing the credential hash and deleting sessions", async () => {
    const username = track("presetpassword")
    const created = await create(username)
    const row = await rowOf(username)
    const [beforeAccount] = await api.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.userId, row.id), eq(accounts.providerId, "credential")))
    await api.db.insert(sessions).values({
      userId: row.id,
      token: `people-test-${row.id}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const keysBefore = await api.db.select().from(agentKeys).where(eq(agentKeys.ownerUserId, row.id))
    expect(keysBefore).toEqual([])

    const reset = await api.as(admin).users.resetPassword(username)
    expect(reset.user.id).toBe(created.user.id)
    expect(reset.password.length).toBeGreaterThanOrEqual(8)
    expect(await api.db.select().from(sessions).where(eq(sessions.userId, row.id))).toEqual([])
    const [afterAccount] = await api.db
      .select()
      .from(accounts)
      .where(and(eq(accounts.userId, row.id), eq(accounts.providerId, "credential")))
    expect(afterAccount?.password).toBeTruthy()
    expect(afterAccount?.password).not.toBe(beforeAccount?.password)
  })
})

/** The same routes with real auth: a created password signs in; a deactivated person can't. */
describe("people with better-auth", () => {
  const ORIGIN = "http://bord.test"
  const created: string[] = []
  let ba: TestApi

  function cookieOf(response: Response): string {
    return response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0]!)
      .join("; ")
  }

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return ba.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
      body: JSON.stringify(body),
    })
  }

  beforeAll(async () => {
    ba = await startApi({ auth: "better-auth", env: { BORD_AUTH_ALLOW_SIGNUP: "true" } })
    created.push("bapeopleadmin", "bapeopleuser")
    const signUp = await post("/api/auth/sign-up/email", {
      email: "bapeopleadmin@bord.test",
      name: "BA Admin",
      username: "bapeopleadmin",
      password: "ba-admin-password",
    })
    expect(signUp.status).toBe(200)
    // The install may already have people, so make the new account an admin.
    await ba.db.update(users).set({ role: "admin" }).where(eq(users.username, "bapeopleadmin"))
  })

  afterAll(async () => {
    if (created.length) await ba?.db.delete(users).where(inArray(users.username, created))
    await ba?.stop()
  })

  it("creates a password that signs in, and deactivation blocks sign-in", async () => {
    const signUp = await post("/api/auth/sign-up/email", {
      email: "bapeopleadmin@bord.test",
      name: "BA Admin",
      username: "bapeopleadmin",
      password: "ba-admin-password",
    })
    // Already signed up in beforeAll: sign in instead.
    const adminSignIn =
      signUp.status === 200
        ? signUp
        : await post("/api/auth/sign-in/username", { username: "bapeopleadmin", password: "ba-admin-password" })
    expect(adminSignIn.status).toBe(200)
    const adminCookie = cookieOf(adminSignIn)

    const create = await post(
      "/api/v1/users",
      { username: "bapeopleuser", displayName: "BA User", email: "bapeopleuser@bord.test" },
      { cookie: adminCookie }
    )
    expect(create.status).toBe(201)
    const made = (await create.json()) as { user: { id: string }; password: string }

    const signIn = await post("/api/auth/sign-in/username", {
      username: "bapeopleuser",
      password: made.password,
    })
    expect(signIn.status).toBe(200)
    const cookie = cookieOf(signIn)
    expect((await ba.request("/api/v1/me", { headers: { cookie } })).status).toBe(200)

    const deactivate = await ba.request("/api/v1/users/bapeopleuser", {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: adminCookie },
      body: JSON.stringify({ deactivated: true }),
    })
    expect(deactivate.status).toBe(200)
    expect((await ba.request("/api/v1/me", { headers: { cookie } })).status).toBe(401)
    const blocked = await post("/api/auth/sign-in/username", {
      username: "bapeopleuser",
      password: made.password,
    })
    expect(blocked.status).toBe(403)

    const reactivate = await ba.request("/api/v1/users/bapeopleuser", {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: adminCookie },
      body: JSON.stringify({ deactivated: false }),
    })
    expect(reactivate.status).toBe(200)
    expect(
      (await post("/api/auth/sign-in/username", { username: "bapeopleuser", password: made.password })).status
    ).toBe(200)
  })
})

describe("last-admin guard under concurrency", () => {
  it("lets only one of two simultaneous demotions of the last two admins through", async () => {
    // Exactly two active admins: `admin` plus a second one.
    await api.db
      .update(users)
      .set({ role: "member" })
      .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt), ne(users.id, admin.id)))
    const second = await create(track("pconcadmin"), "admin")
    const before = await api.db
      .select({ username: users.username })
      .from(users)
      .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt)))
    expect(before.map((u) => u.username).sort()).toEqual([admin.username, second.user.username].sort())
    const results = await Promise.allSettled([
      api.as(admin).users.update(admin.id, { role: "member" }),
      api.as(admin).users.update(second.user.id, { role: "member" }),
    ])
    const ok = results.filter((r) => r.status === "fulfilled")
    const refused = results.filter((r) => r.status === "rejected")
    expect(ok).toHaveLength(1)
    expect(refused).toHaveLength(1)
    // 409 from the guard; 403 if the self-demotion landed first and the other
    // request authenticated after it (no longer an admin). Either way: one left.
    expect([403, 409]).toContain(((refused[0] as PromiseRejectedResult).reason as { status: number }).status)
    const admins = await api.db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, "admin"), isNull(users.deactivatedAt)))
    expect(admins).toHaveLength(1)
    // Put `admin` back as an admin for anything after this.
    if (admins[0]!.id !== admin.id) await api.db.update(users).set({ role: "admin" }).where(eq(users.id, admin.id))
  })
})

describe("event streams", () => {
  it("end when stillAllowed answers false on a heartbeat", async () => {
    let allowed = true
    const response = eventStream(api.db, { projectIds: null, issueId: null, types: null, userId: null }, 0, {
      heartbeatMs: 20,
      pollMs: 10_000,
      stillAllowed: async () => allowed,
    })
    const reader = response.body!.getReader()
    await reader.read() // ": connected"
    allowed = false
    const deadline = Date.now() + 2_000
    let done = false
    while (!done && Date.now() < deadline) done = (await reader.read()).done
    expect(done).toBe(true)
  })
})
