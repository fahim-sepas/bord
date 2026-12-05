import type { BordEventData, Issue } from "@bord/contracts"
import { eventLog, type UserRow } from "@bord/db"
import { and, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let alice: UserRow
let ronin: UserRow
let claudeKey: string
let scopedKey: string
let a: Issue, b: Issue, c: Issue, outside: Issue

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "REL", name: "Relations" })
  const other = await api.as(ronin).projects.create({ key: "RLX", name: "Elsewhere" })
  scopedKey = await api.agentKey(ronin, "relbot", (await api.as(ronin).projects.get("REL")).id)
  a = await api.as(alice).issues.create({ project: "REL", title: "A" })
  b = await api.as(alice).issues.create({ project: "REL", title: "B" })
  c = await api.as(alice).issues.create({ project: "REL", title: "C" })
  outside = await api.as(alice).issues.create({ project: other.key, title: "Outside" })
})

afterAll(async () => {
  await api?.stop()
})

const types = async (issue: Issue, as = api.as(alice)) =>
  (await as.relations.list(issue.key)).items.map((r) => `${r.type}:${r.issue.key}`).sort()

describe("relations", () => {
  it("adds blocks / relates_to / duplicate_of and reads each from both sides", async () => {
    const blocks = await api.as(alice).relations.add(a.key, { type: "blocks", issue: b.key })
    expect(blocks).toMatchObject({
      type: "blocks",
      issue: { id: b.id, key: b.key, title: "B", state: "backlog" },
      createdBy: { kind: "user", username: "alice" },
    })
    await api.as(alice).relations.add(a.key, { type: "relates_to", issue: c.id })
    // blocked_by is stored as the other issue blocking this one.
    const blockedBy = await api.asAgent(claudeKey).relations.add(c.key, { type: "blocked_by", issue: b.key })
    expect(blockedBy).toMatchObject({ type: "blocked_by", createdBy: { kind: "agent", displayName: "claude via ronin" } })
    await api.as(alice).relations.add(c.key, { type: "duplicate_of", issue: outside.key })

    expect(await types(a)).toEqual([`blocks:${b.key}`, `relates_to:${c.key}`])
    expect(await types(b)).toEqual([`blocked_by:${a.key}`, `blocks:${c.key}`])
    expect(await types(c)).toEqual([`blocked_by:${b.key}`, `duplicate_of:${outside.key}`, `relates_to:${a.key}`])
    expect(await types(outside)).toEqual([`duplicated_by:${c.key}`])
  })

  it("refuses self-relations, duplicates, and two-issue block cycles", async () => {
    await expect(api.as(alice).relations.add(a.key, { type: "relates_to", issue: a.key })).rejects.toMatchObject({ status: 400 })
    await expect(api.as(alice).relations.add(a.key, { type: "blocks", issue: b.key })).rejects.toMatchObject({ status: 409 })
    await expect(api.as(alice).relations.add(c.key, { type: "relates_to", issue: a.key })).rejects.toMatchObject({ status: 409 })
    await expect(api.as(alice).relations.add(b.key, { type: "blocks", issue: a.key })).rejects.toMatchObject({ status: 409 })
    await expect(api.as(alice).relations.add(a.key, { type: "blocks", issue: "REL-999" })).rejects.toMatchObject({ status: 404 })
  })

  it("appends relation.changed for both issues", async () => {
    const d = await api.as(alice).issues.create({ project: "REL", title: "D" })
    const rel = await api.as(alice).relations.add(d.key, { type: "duplicate_of", issue: a.key })
    for (const issue of [d, a]) {
      const rows = await api.db
        .select()
        .from(eventLog)
        .where(and(eq(eventLog.issueId, issue.id), eq(eventLog.type, "relation.changed")))
      const data = rows.at(-1)!.data as BordEventData
      expect(data.changes?.relation).toEqual({
        from: null,
        to: { id: rel.id, type: "duplicate_of", fromIssueId: d.id, toIssueId: a.id },
      })
    }
    await api.as(alice).relations.remove(a.key, rel.id)
    const rows = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.issueId, d.id), eq(eventLog.type, "relation.changed")))
    expect((rows.at(-1)!.data as BordEventData).changes?.relation).toMatchObject({ from: { id: rel.id }, to: null })
  })

  it("removes a relation from either side, but only through an issue it belongs to", async () => {
    const rel = (await api.as(alice).relations.list(a.key)).items.find((r) => r.type === "relates_to")!
    await expect(api.as(alice).relations.remove(b.key, rel.id)).rejects.toMatchObject({ status: 404 })
    expect(await api.as(alice).relations.remove(c.key, rel.id)).toEqual({ ok: true })
    expect(await types(a)).toEqual([`blocks:${b.key}`])
    await expect(api.as(alice).relations.remove(c.key, rel.id)).rejects.toMatchObject({ status: 404 })
  })

  it("hides other projects from a project-scoped agent", async () => {
    const bot = api.asAgent(scopedKey)
    expect(await types(c, bot)).toEqual([`blocked_by:${b.key}`])
    await expect(bot.relations.add(a.key, { type: "relates_to", issue: outside.key })).rejects.toMatchObject({ status: 404 })
    await expect(bot.relations.list(outside.key)).rejects.toMatchObject({ status: 404 })
    const dup = (await api.as(alice).relations.list(c.key)).items.find((r) => r.type === "duplicate_of")!
    await expect(bot.relations.remove(c.key, dup.id)).rejects.toMatchObject({ status: 404 })
    expect(await types(c)).toContain(`duplicate_of:${outside.key}`)
  })
})
