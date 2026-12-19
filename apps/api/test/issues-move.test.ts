import type { Issue } from "@bord/contracts"
import { activity, eventLog, type UserRow } from "@bord/db"
import { asc, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let claudeKey: string

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "MOV", name: "Moves" })
  await api.as(ronin).projects.create({ key: "MOX", name: "Elsewhere" })
})

afterAll(async () => {
  await api?.stop()
})

/** Keys of the project's issues in `state`, in board order. */
async function column(state: Issue["state"], project = "MOV") {
  const page = await api.as(ronin).issues.list({ project: [project], state: [state], sort: "manual", limit: 100 })
  return page.items.map((i) => i.key)
}

async function create(title: string, state: Issue["state"] = "todo") {
  return api.as(ronin).issues.create({ project: "MOV", title, state })
}

describe("issue order on the board", () => {
  it("puts new issues on top, and ranks compare bytewise", async () => {
    const a = await create("A")
    const b = await create("B")
    const c = await create("C")
    expect(await column("todo")).toEqual([c.key, b.key, a.key])
    expect(c.rank < b.rank && b.rank < a.rank).toBe(true)
  })

  it("places an issue between, after or before neighbours, without touching others or the thread", async () => {
    const [c, b, a] = await column("todo")
    const before = await api.as(ronin).issues.get(a!)
    const moved = await api.as(ronin).issues.move(a!, { after: c, before: b })
    expect(await column("todo")).toEqual([c, a, b])
    expect(moved.updatedAt).toBe(before.updatedAt) // a reorder isn't an edit
    const events = await api.db.select().from(eventLog).where(eq(eventLog.issueId, moved.id))
    expect(events.map((e) => e.type)).toEqual(["issue.created"])
    // A reorder is layout, not history: only the creation snapshot is kept.
    const history = await api.db.select().from(activity).where(eq(activity.issueId, moved.id))
    expect(history.map((row) => row.entry.kind)).toEqual(["issue_created"])

    await api.as(ronin).issues.move(c!, { after: b }) // to the bottom
    expect(await column("todo")).toEqual([a, b, c])
    await api.as(ronin).issues.move(c!, { before: a }) // to the top
    expect(await column("todo")).toEqual([c, a, b])
    await api.as(ronin).issues.move(b!, { after: c }) // after: before whatever follows c
    expect(await column("todo")).toEqual([c, b, a])
  })

  it("moves to another column at a position, as an edit with native history", async () => {
    const [x] = await column("todo")
    const d = await create("D", "in_progress")
    const e = await create("E", "in_progress")
    const moved = await api.as(ronin).issues.move(x!, { state: "in_progress", after: e.key, before: d.key })
    expect(moved.state).toBe("in_progress")
    expect(await column("in_progress")).toEqual([e.key, x, d.key])
    const events = await api.db.select().from(eventLog).where(eq(eventLog.issueId, moved.id))
    expect(events.map((ev) => ev.type)).toContain("issue.updated")
    const history = await api.db.select().from(activity).where(eq(activity.issueId, moved.id)).orderBy(asc(activity.position))
    expect(history.at(-1)?.entry).toMatchObject({
      kind: "issue_updated",
      changes: [{ field: "state", from: "todo", to: "in_progress" }],
    })

    // Into an empty column: a state change alone keeps its rank.
    const into = await api.as(ronin).issues.move(e.key, { state: "in_review" })
    expect(into.rank).toBe(e.rank)
    expect(await column("in_review")).toEqual([e.key])
  })

  it("copes with stale neighbours: reversed ranks place it right after `after`", async () => {
    const p = await create("P")
    const q = await create("Q")
    const r = await create("R") // R, Q, P on top
    // The client thinks P comes before R; it doesn't (any more).
    await api.as(ronin).issues.move(q.key, { after: p.key, before: r.key })
    const order = await column("todo")
    expect(order.indexOf(q.key)).toBe(order.indexOf(p.key) + 1)
    expect(order.indexOf(r.key)).toBeLessThan(order.indexOf(p.key))
  })

  it("never lands on another column's rank: issues elsewhere sit between a column's cards", async () => {
    await api.as(ronin).projects.create({ key: "MOT", name: "Ties" })
    const make = (title: string, state: Issue["state"]) => api.as(ronin).issues.create({ project: "MOT", title, state })
    const a = await make("A", "todo")
    const b = await make("B", "in_progress")
    const c = await make("C", "todo")
    const d = await make("D", "todo") // todo: D, C, A; B's rank sits between C and A
    await api.as(ronin).issues.move(d.key, { after: c.key, before: a.key })
    expect(await column("todo", "MOT")).toEqual([c.key, d.key, a.key])
    await api.as(ronin).issues.move(b.key, { state: "todo" }) // keeps its rank: between D and A
    expect(await column("todo", "MOT")).toEqual([c.key, d.key, b.key, a.key])
    await api.as(ronin).issues.move(c.key, { after: b.key, before: a.key })
    expect(await column("todo", "MOT")).toEqual([d.key, b.key, c.key, a.key])
    const page = await api.as(ronin).issues.list({ project: ["MOT"], sort: "manual" })
    expect(new Set(page.items.map((i) => i.rank)).size).toBe(page.items.length)
  })

  it("refuses neighbours elsewhere, itself, an empty body and agents closing issues", async () => {
    const [first, second] = await column("todo")
    const other = await api.as(ronin).issues.create({ project: "MOX", title: "Away" })
    await expect(api.as(ronin).issues.move(first!, { after: other.key })).rejects.toMatchObject({ status: 400 })
    await expect(api.as(ronin).issues.move(first!, { before: first })).rejects.toMatchObject({ status: 400 })
    await expect(api.as(ronin).issues.move(first!, {})).rejects.toMatchObject({ status: 400 })
    await expect(api.as(ronin).issues.move(first!, { after: "MOV-999" })).rejects.toMatchObject({ status: 400 })
    await expect(api.asAgent(claudeKey).issues.move(first!, { state: "done" })).rejects.toMatchObject({ status: 403 })
    // Agents may reorder.
    await api.asAgent(claudeKey).issues.move(first!, { after: second })
    expect((await column("todo")).slice(0, 2)).toEqual([second, first])
  })

  it("refuses to move an archived issue", async () => {
    const z = await create("Z")
    await api.as(ronin).issues.archive(z.key)
    const [top] = await column("todo")
    await expect(api.as(ronin).issues.move(z.key, { before: top })).rejects.toMatchObject({ status: 409 })
  })

  it("keeps many moves to the same spot apart", async () => {
    const [top, next] = await column("todo")
    let previous = top!
    const fresh = await Promise.all(Array.from({ length: 5 }, (_, i) => create(`N${i}`, "backlog")))
    for (const issue of fresh) {
      await api.as(ronin).issues.move(issue.key, { state: "todo", after: previous, before: next })
      previous = issue.key
    }
    const order = await column("todo")
    expect(order.slice(0, 7)).toEqual([top, ...fresh.map((i) => i.key), next])
  })
})
