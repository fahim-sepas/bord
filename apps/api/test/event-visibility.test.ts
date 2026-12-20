import { agentKeys, eventLog, projects, users, type UserRow } from "@bord/db"
import { asc, eq, gt, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Actor } from "../src/auth/types.ts"
import { stillAllowed } from "../src/routes/events.ts"
import { eventVisible } from "../src/services/event-visibility.ts"
import { appendEvent, headCursor, readEvents, toBordEvents, type EventFilter } from "../src/services/events.ts"
import { startApi, type TestApi } from "./harness.ts"

const PROJECT_KEYS = ["EVIS", "EVIS2"] as const
const USERNAMES = [
  "evvis-admin",
  "evvis-alice",
  "evvis-bob",
  "evvis-temp-admin",
  "evvis-temp-member",
  "evvis-owner",
] as const

let api: TestApi
let baseline = 0
let start = 0
let admin: UserRow
let alice: UserRow
let bob: UserRow
let tempAdmin: UserRow
let tempMember: UserRow
let owner: UserRow
let p1: { id: string }
let p2: { id: string }
let i1: { id: string }
let i2: { id: string }
let agentActor: Extract<Actor, { kind: "agent" }>

beforeAll(async () => {
  api = await startApi()
  baseline = await headCursor(api.db)

  admin = await api.user("evvis-admin", "admin")
  alice = await api.user("evvis-alice")
  bob = await api.user("evvis-bob")
  tempAdmin = await api.user("evvis-temp-admin", "admin")
  tempMember = await api.user("evvis-temp-member")
  owner = await api.user("evvis-owner")

  p1 = await api.as(admin).projects.create({ key: "EVIS", name: "Event visibility" })
  p2 = await api.as(admin).projects.create({ key: "EVIS2", name: "Event visibility other" })
  i1 = await api.as(alice).issues.create({ project: "EVIS", title: "Visibility one" })
  i2 = await api.as(alice).issues.create({ project: "EVIS2", title: "Visibility two" })

  const authKey = await api.as(owner).agentKeys.create({ name: "evvis-agent", projectId: p1.id })
  agentActor = { kind: "agent", agentKeyId: authKey.id, agentName: authKey.name, owner, projectScope: p1.id }

  start = await headCursor(api.db)
})

afterAll(async () => {
  if (api) {
    await api.db.delete(eventLog).where(gt(eventLog.id, baseline))
    await api.db.delete(projects).where(inArray(projects.key, [...PROJECT_KEYS]))
    await api.db.delete(agentKeys).where(inArray(agentKeys.name, ["evvis-agent"]))
    await api.db.delete(users).where(inArray(users.username, [...USERNAMES]))
    await api.stop()
  }
})

describe("eventVisible matches SQL event visibility", () => {
  it("compares the pure predicate to readEvents for every filter shape", async () => {
    await appendEvent(api.db, {
      type: "issue.created",
      actor: { kind: "user", user: alice },
      projectId: p1.id,
      issueId: i1.id,
    })
    await appendEvent(api.db, {
      type: "issue.updated",
      actor: { kind: "user", user: bob },
      projectId: p2.id,
      issueId: i2.id,
    })
    await appendEvent(api.db, {
      type: "comment.created",
      actor: { kind: "user", user: admin },
      projectId: p1.id,
      issueId: i1.id,
      messageId: "1",
    })
    // Project-less event (null projectId), visible only without a project filter.
    await appendEvent(api.db, { type: "project.changed", actor: null, projectId: null })
    await appendEvent(api.db, { type: "project.changed", actor: { kind: "user", user: alice }, projectId: p1.id })
    await appendEvent(api.db, {
      type: "inbox.changed",
      actor: null,
      projectId: p1.id,
      userId: alice.id,
    })
    await appendEvent(api.db, {
      type: "inbox.changed",
      actor: null,
      projectId: p2.id,
      userId: bob.id,
    })
    await appendEvent(api.db, {
      type: "agent_key.changed",
      actor: { kind: "user", user: alice },
      projectId: p1.id,
      userId: alice.id,
      data: { agentKeyId: i1.id },
    })
    await appendEvent(api.db, {
      type: "agent_key.changed",
      actor: { kind: "user", user: bob },
      userId: bob.id,
      data: { agentKeyId: i2.id },
    })
    // Null key owner: only admins see it.
    await appendEvent(api.db, { type: "agent_key.changed", actor: null, userId: null })
    await appendEvent(api.db, { type: "webhook.changed", actor: { kind: "user", user: admin }, projectId: null })
    // A webhook event carrying another user's id is still hidden from non-admins
    // and from an admin whose own id is different.
    await appendEvent(api.db, {
      type: "webhook.changed",
      actor: { kind: "user", user: bob },
      projectId: p1.id,
      userId: bob.id,
    })
    await appendEvent(api.db, {
      type: "task.changed",
      actor: { kind: "user", user: bob },
      projectId: p2.id,
      issueId: i2.id,
    })
    // Issue filter applies independently of the project column.
    await appendEvent(api.db, { type: "task.changed", actor: null, projectId: null, issueId: i1.id })

    const rows = await api.db
      .select()
      .from(eventLog)
      .where(gt(eventLog.id, start))
      .orderBy(asc(eventLog.id))
    const all = await toBordEvents(api.db, rows)
    expect(all).toHaveLength(14)
    expect(all.some((e) => e.projectId === null)).toBe(true)
    expect(all.some((e) => e.type === "webhook.changed")).toBe(true)
    expect(all.some((e) => e.type === "agent_key.changed" && e.userId === null)).toBe(true)
    expect(all.some((e) => e.type === "inbox.changed" && e.userId === alice.id)).toBe(true)
    expect(all.some((e) => e.userId === bob.id && e.type === "inbox.changed")).toBe(true)

    const base: EventFilter = {
      projectIds: null,
      issueId: null,
      types: null,
      userId: null,
      isAdmin: false,
    }
    const cases: [string, EventFilter][] = [
      ["member all", base],
      ["member empty project list", { ...base, projectIds: [] }],
      ["member empty type list", { ...base, types: [] }],
      ["member project P1", { ...base, projectIds: [p1.id] }],
      ["member projects P1 and P2", { ...base, projectIds: [p1.id, p2.id] }],
      ["member issue I1", { ...base, issueId: i1.id }],
      ["member issue I1 in P2", { ...base, projectIds: [p2.id], issueId: i1.id }],
      ["member issue I1 in P1", { ...base, projectIds: [p1.id], issueId: i1.id }],
      ["member type issue.created", { ...base, types: ["issue.created"] }],
      ["member types comment and project", { ...base, types: ["comment.created", "project.changed"] }],
      ["member own alice", { ...base, userId: alice.id }],
      ["member own bob", { ...base, userId: bob.id }],
      ["member own alice in P1", { ...base, projectIds: [p1.id], userId: alice.id }],
      ["admin own id", { ...base, isAdmin: true, userId: admin.id }],
      ["admin no user", { ...base, isAdmin: true }],
      ["admin own bob", { ...base, isAdmin: true, userId: bob.id }],
      ["admin own alice in P1", { ...base, isAdmin: true, projectIds: [p1.id], userId: alice.id }],
      ["admin webhook only", { ...base, isAdmin: true, types: ["webhook.changed"], userId: admin.id }],
      ["admin agent keys only", { ...base, isAdmin: true, types: ["agent_key.changed"], userId: admin.id }],
      ["admin empty project list", { ...base, isAdmin: true, projectIds: [], userId: admin.id }],
      ["admin empty type list", { ...base, isAdmin: true, types: [], userId: admin.id }],
      ["agent unscoped", { ...base, userId: null }],
      ["agent scoped P1", { ...base, projectIds: [p1.id] }],
      ["agent scoped P1 issue.created", { ...base, projectIds: [p1.id], types: ["issue.created"] }],
      ["agent asked no matching project", { ...base, projectIds: [] }],
    ]

    for (const [name, filter] of cases) {
      const actual = await readEvents(api.db, filter, start, 1_000)
      const expected = all.filter((event) => eventVisible(filter, event))
      expect(actual.map((event) => event.cursor), name).toEqual(expected.map((event) => event.cursor))
    }
  })
})

describe("event visibility auth revalidation", () => {
  it("stops when a person's admin role changes or the person is deactivated", async () => {
    const snapshot: Actor = { kind: "user", user: tempAdmin }
    expect(await stillAllowed(api.db, snapshot)).toBe(true)
    await api.db.update(users).set({ role: "member" }).where(eq(users.id, tempAdmin.id))
    expect(await stillAllowed(api.db, snapshot)).toBe(false)

    const memberSnapshot: Actor = { kind: "user", user: tempMember }
    expect(await stillAllowed(api.db, memberSnapshot)).toBe(true)
    await api.db.update(users).set({ role: "admin" }).where(eq(users.id, tempMember.id))
    expect(await stillAllowed(api.db, memberSnapshot)).toBe(false)
    await api.db.update(users).set({ role: "member" }).where(eq(users.id, tempMember.id))
    expect(await stillAllowed(api.db, memberSnapshot)).toBe(true)

    await api.db.update(users).set({ deactivatedAt: new Date() }).where(eq(users.id, tempMember.id))
    expect(await stillAllowed(api.db, memberSnapshot)).toBe(false)
  })

  it("revalidates an agent key's revocation, scope and owner", async () => {
    expect(await stillAllowed(api.db, agentActor)).toBe(true)

    await api.db.update(agentKeys).set({ projectId: p2.id }).where(eq(agentKeys.id, agentActor.agentKeyId))
    expect(await stillAllowed(api.db, agentActor)).toBe(false)
    await api.db.update(agentKeys).set({ projectId: p1.id }).where(eq(agentKeys.id, agentActor.agentKeyId))
    expect(await stillAllowed(api.db, agentActor)).toBe(true)

    await api.db.update(users).set({ deactivatedAt: new Date() }).where(eq(users.id, owner.id))
    expect(await stillAllowed(api.db, agentActor)).toBe(false)
    await api.db.update(users).set({ deactivatedAt: null }).where(eq(users.id, owner.id))
    expect(await stillAllowed(api.db, agentActor)).toBe(true)

    await api.db.update(agentKeys).set({ ownerUserId: alice.id }).where(eq(agentKeys.id, agentActor.agentKeyId))
    expect(await stillAllowed(api.db, agentActor)).toBe(false)
    await api.db.update(agentKeys).set({ ownerUserId: owner.id }).where(eq(agentKeys.id, agentActor.agentKeyId))
    expect(await stillAllowed(api.db, agentActor)).toBe(true)

    await api.db.update(agentKeys).set({ revokedAt: new Date() }).where(eq(agentKeys.id, agentActor.agentKeyId))
    expect(await stillAllowed(api.db, agentActor)).toBe(false)
  })
})

describe("event cursor validation on the SSE route", () => {
  const badCursors = [
    "nope",
    "-1",
    "1.5",
    "1e3",
    "+1",
    "0x10",
    " 1",
    "9007199254740992",
    "18446744073709551615",
    "999999999999999999999999999999999999999",
    "Infinity",
    "NaN",
  ]
  const badHeaders = badCursors.filter((cursor) => cursor.trim() === cursor)

  it.each(badCursors)("rejects malformed ?after=%s", async (cursor) => {
    const res = await api.request(`/api/v1/events?after=${encodeURIComponent(cursor)}`, {
      headers: { "x-bord-user": alice.id, accept: "text/event-stream" },
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("invalid cursor")
  })

  it.each(badHeaders)("rejects malformed Last-Event-ID %s", async (cursor) => {
    const res = await api.request("/api/v1/events", {
      headers: { "x-bord-user": alice.id, accept: "text/event-stream", "last-event-id": cursor },
    })
    expect(res.status).toBe(400)
    expect(await res.text()).toContain("invalid cursor")
  })

  it("still accepts an empty or safe-integer cursor", async () => {
    const controller = new AbortController()
    const res = await api.request("/api/v1/events?after=9007199254740991", {
      headers: { "x-bord-user": alice.id, accept: "text/event-stream" },
      signal: controller.signal,
    })
    expect(res.status).toBe(200)
    controller.abort()
    await res.body?.cancel().catch(() => {})
  })
})
