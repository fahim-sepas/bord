import { eventLog, inboxItems, projects } from "@bord/db"
import { desc, eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: Awaited<ReturnType<TestApi["user"]>>
let alice: Awaited<ReturnType<TestApi["user"]>>
let bob: Awaited<ReturnType<TestApi["user"]>>

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  bob = await api.user("bob")
  await api.as(ronin).projects.create({ key: "KEYS", name: "Keys" })
})

afterAll(async () => {
  // The test database is shared by every file: leave no issues (or their inbox items) behind.
  await api?.db.delete(projects).where(inArray(projects.key, ["KEYS"]))
  await api?.stop()
})

async function lastEvent() {
  const [row] = await api.db.select().from(eventLog).orderBy(desc(eventLog.id)).limit(1)
  return row!
}

describe("agent keys", () => {
  it("creates a key whose plaintext works once shown, scoped to a project", async () => {
    const project = await api.as(alice).projects.get("KEYS")
    const created = await api.as(alice).agentKeys.create({ name: "Codex", projectId: project.id })
    expect(created).toMatchObject({ name: "Codex", ownerUserId: alice.id, projectId: project.id, revokedAt: null })
    expect(created.key).toMatch(/^bord_ak_/)
    expect(created.key.startsWith(created.prefix)).toBe(true)
    expect(await lastEvent()).toMatchObject({ type: "agent_key.changed", data: { agentKeyId: created.id } })

    const me = await api.asAgent(created.key).me()
    expect(me).toMatchObject({ actor: { kind: "agent", displayName: "Codex via alice" }, projectScope: project.id })

    const listed = await api.as(alice).agentKeys.list()
    expect(listed.items.map((k) => k.id)).toContain(created.id)
    expect(JSON.stringify(listed)).not.toContain(created.key)
  })

  it("refuses a second live key with the same name, and agents altogether", async () => {
    await api.as(bob).agentKeys.create({ name: "helper" })
    await expect(api.as(bob).agentKeys.create({ name: "HELPER" })).rejects.toMatchObject({ status: 409 })
    const key = await api.agentKey(bob, "other")
    await expect(api.asAgent(key).agentKeys.create({ name: "spawn" })).rejects.toMatchObject({ status: 403 })
  })

  it("lists only your own keys unless an admin asks for all", async () => {
    const bobs = await api.as(bob).agentKeys.list()
    expect(bobs.items.every((k) => k.ownerUserId === bob.id)).toBe(true)
    await expect(api.as(bob).agentKeys.list({ all: true })).rejects.toMatchObject({ status: 403 })
    const all = await api.as(ronin).agentKeys.list({ all: true })
    const owners = new Set(all.items.map((k) => k.ownerUserId))
    expect(owners.has(alice.id) && owners.has(bob.id)).toBe(true)
  })

  it("admins create keys for others; members can't", async () => {
    const forBob = await api.as(ronin).agentKeys.create({ name: "ci", ownerUserId: bob.id })
    expect(forBob.ownerUserId).toBe(bob.id)
    await expect(api.as(alice).agentKeys.create({ name: "ci", ownerUserId: bob.id })).rejects.toMatchObject({
      status: 403,
    })
  })

  it("revokes: owner or admin; the key stops working; filters by revoked", async () => {
    const created = await api.as(alice).agentKeys.create({ name: "temp" })
    await expect(api.as(bob).agentKeys.revoke(created.id)).rejects.toMatchObject({ status: 404 })
    const revoked = await api.as(alice).agentKeys.revoke(created.id)
    expect(revoked.revokedAt).not.toBeNull()
    expect((await api.as(alice).agentKeys.revoke(created.id)).revokedAt).toBe(revoked.revokedAt)
    await expect(api.asAgent(created.key).me()).rejects.toMatchObject({ status: 401 })

    const live = await api.as(alice).agentKeys.list({ revoked: false })
    expect(live.items.map((k) => k.id)).not.toContain(created.id)
    const gone = await api.as(alice).agentKeys.list({ revoked: true })
    expect(gone.items.map((k) => k.id)).toEqual([created.id])

    const another = await api.as(bob).agentKeys.create({ name: "temp" })
    expect((await api.as(ronin).agentKeys.revoke(another.id)).revokedAt).not.toBeNull()
  })
})

describe("webhooks", () => {
  it("admin CRUD with a generated secret shown once", async () => {
    const project = await api.as(ronin).projects.get("KEYS")
    const created = await api.as(ronin).webhooks.create({
      url: "https://hooks.example.com/bord",
      events: ["issue.created", "issue.created", "task.changed"],
      projectId: project.id,
    })
    expect(created).toMatchObject({ events: ["issue.created", "task.changed"], projectId: project.id, active: true })
    expect(created.secret).toMatch(/^whsec_/)
    expect(await lastEvent()).toMatchObject({ type: "webhook.changed", data: { webhookId: created.id } })

    const got = await api.as(ronin).webhooks.get(created.id)
    expect(got).not.toHaveProperty("secret")
    expect((await api.as(ronin).webhooks.list()).items.map((w) => w.id)).toContain(created.id)

    const updated = await api.as(ronin).webhooks.update(created.id, { active: false, events: [] })
    expect(updated).toMatchObject({ active: false, events: [] })

    const own = await api.as(ronin).webhooks.create({ url: "https://hooks.example.com/2", secret: "a-secret-of-16-chars" })
    expect(own.secret).toBe("a-secret-of-16-chars")

    expect(await api.as(ronin).webhooks.delete(created.id)).toEqual({ ok: true })
    await expect(api.as(ronin).webhooks.get(created.id)).rejects.toMatchObject({ status: 404 })
  })

  it("is admin only", async () => {
    await expect(api.as(alice).webhooks.list()).rejects.toMatchObject({ status: 403 })
    await expect(api.as(alice).webhooks.create({ url: "https://x.example.com" })).rejects.toMatchObject({ status: 403 })
    await expect(
      api.as(ronin).webhooks.create({ url: "https://x.example.com", projectId: "01890000-0000-7000-8000-000000000000" })
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe("inbox", () => {
  it("lists your items newest first, filters unread, marks read and unread", async () => {
    const issue = await api.as(ronin).issues.create({ project: "KEYS", title: "Inbox fodder" })
    const at = (s: number) => new Date(Date.UTC(2026, 11, 5, 12, 0, s))
    const [a, b, c] = await api.db
      .insert(inboxItems)
      .values([
        { userId: alice.id, kind: "assigned", issueId: issue.id, actorUserId: ronin.id, summary: "Ronin assigned you", createdAt: at(1) },
        { userId: alice.id, kind: "mentioned", issueId: issue.id, actorUserId: ronin.id, actorAgentName: "claude", summary: "claude via ronin mentioned you", createdAt: at(2) },
        { userId: alice.id, kind: "needs_input", issueId: issue.id, summary: "A task asks: which db?", createdAt: at(3) },
      ])
      .returning()
    await api.db.insert(inboxItems).values({ userId: bob.id, kind: "assigned", issueId: issue.id, summary: "not alice's" })

    const list = await api.as(alice).inbox.list()
    expect(list.items.map((i) => i.id)).toEqual([c!.id, b!.id, a!.id])
    expect(list.items[0]).toMatchObject({ kind: "needs_input", actor: null, issueKey: issue.key, issueTitle: "Inbox fodder", readAt: null })
    expect(list.items[1]!.actor).toMatchObject({ kind: "agent", displayName: "claude via ronin" })

    const page = await api.as(alice).inbox.list({ limit: 2 })
    expect(page.items).toHaveLength(2)
    expect((await api.as(alice).inbox.list({ limit: 2, cursor: page.nextCursor! })).items.map((i) => i.id)).toEqual([a!.id])

    expect(await api.as(alice).inbox.markRead({ ids: [a!.id, b!.id] })).toEqual({ updated: 2 })
    expect(await lastEvent()).toMatchObject({ type: "inbox.changed", userId: alice.id })
    expect((await api.as(alice).inbox.list({ unread: true })).items.map((i) => i.id)).toEqual([c!.id])
    // Someone else's ids don't change.
    const [bobs] = await api.db.select().from(inboxItems).where(eq(inboxItems.userId, bob.id))
    expect(await api.as(alice).inbox.markRead({ ids: [bobs!.id] })).toEqual({ updated: 0 })

    expect(await api.as(alice).inbox.markRead({})).toEqual({ updated: 1 })
    expect((await api.as(alice).inbox.list({ unread: true })).items).toEqual([])
    expect(await api.as(alice).inbox.markRead({ ids: [c!.id], read: false })).toEqual({ updated: 1 })
    expect((await api.as(alice).inbox.list({ unread: true })).items.map((i) => i.id)).toEqual([c!.id])
  })

  it("lets an agent read and mark its owner's inbox", async () => {
    const key = await api.agentKey(alice, "inbox-bot")
    const agent = api.asAgent(key)
    const issue = await api.as(ronin).issues.create({ project: "KEYS", title: "Agent inbox" })
    const [item] = await api.db
      .insert(inboxItems)
      .values({ userId: alice.id, kind: "needs_input", issueId: issue.id, summary: "A task asks: ok?" })
      .returning()

    const list = await agent.inbox.list({ unread: true })
    expect(list.items.map((i) => i.id)).toContain(item!.id)
    expect(await agent.inbox.markRead({ ids: [item!.id] })).toEqual({ updated: 1 })
    const [row] = await api.db.select().from(inboxItems).where(eq(inboxItems.id, item!.id))
    expect(row!.readAt).not.toBeNull()
  })
})
