import { readFile } from "node:fs/promises"
import type { BordEventData, Issue } from "@bord/contracts"
import { eventLog, issueRelations, type UserRow } from "@bord/db"
import { and, eq, or, sql, TransactionRollbackError } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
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

  it("keeps duplicate_of directional rows independent of unordered pairs", async () => {
    const x = await api.as(alice).issues.create({ project: "REL", title: "Dup X" })
    const y = await api.as(alice).issues.create({ project: "REL", title: "Dup Y" })
    const forward = await api.as(alice).relations.add(x.key, { type: "duplicate_of", issue: y.key })
    const reverse = await api.as(alice).relations.add(y.key, { type: "duplicate_of", issue: x.key })
    expect(forward).toMatchObject({ type: "duplicate_of", issue: { id: y.id } })
    expect(reverse).toMatchObject({ type: "duplicate_of", issue: { id: x.id } })
    const rows = await api.db
      .select()
      .from(issueRelations)
      .where(
        and(
          eq(issueRelations.type, "duplicate_of"),
          or(
            and(eq(issueRelations.fromIssueId, x.id), eq(issueRelations.toIssueId, y.id)),
            and(eq(issueRelations.fromIssueId, y.id), eq(issueRelations.toIssueId, x.id))
          )
        )
      )
    expect(rows.map((r) => [r.fromIssueId, r.toIssueId]).sort()).toEqual(
      [
        [x.id, y.id],
        [y.id, x.id],
      ].sort()
    )
  })

  for (const type of ["blocks", "relates_to"] as const) {
    it(`rejects opposite-direction ${type} races with one 201 and one 409 after both prechecks`, async () => {
      const x = await api.as(alice).issues.create({ project: "REL", title: `Race ${type} X` })
      const y = await api.as(alice).issues.create({ project: "REL", title: `Race ${type} Y` })
      const duplicate = await api.as(alice).relations.add(x.key, { type: "duplicate_of", issue: y.key })

      let acquired!: () => void
      const locked = new Promise<void>((resolve) => (acquired = resolve))
      let release!: () => void
      const gate = new Promise<void>((resolve) => (release = resolve))
      let holderPid = 0

      const lock = api.db.transaction(async (tx) => {
        const [row] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
        holderPid = Number(row!.pid)
        await tx.execute(sql`lock table bord.issue_relations in share mode`)
        acquired()
        await gate
      })
      await locked

      const attempt = (from: Issue, to: Issue) =>
        api
          .as(alice)
          .relations.add(from.key, { type, issue: to.key })
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error })
          )
      const first = attempt(x, y)
      const second = attempt(y, x)

      try {
        await vi.waitFor(
          async () => {
            const blocked = await api.db.execute<{ pid: number }>(sql`
              select pid from pg_stat_activity
              where datname = current_database()
                and wait_event_type = 'Lock'
                and ${holderPid} = any(pg_blocking_pids(pid))
            `)
            expect(blocked).toHaveLength(2)
          },
          { interval: 10, timeout: 3000 }
        )
      } finally {
        release()
        await lock
      }

      const results = await Promise.all([first, second])
      expect(results.filter((r) => r.ok)).toHaveLength(1)
      const failed = results.find((r) => !r.ok)
      expect(failed).toBeDefined()
      if (failed && !failed.ok) expect(failed.error).toMatchObject({ status: 409 })

      const pairRows = await api.db
        .select()
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.type, type),
            or(
              and(eq(issueRelations.fromIssueId, x.id), eq(issueRelations.toIssueId, y.id)),
              and(eq(issueRelations.fromIssueId, y.id), eq(issueRelations.toIssueId, x.id))
            )
          )
        )
      expect(pairRows).toHaveLength(1)

      const duplicateRows = await api.db
        .select()
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.type, "duplicate_of"),
            or(
              and(eq(issueRelations.fromIssueId, x.id), eq(issueRelations.toIssueId, y.id)),
              and(eq(issueRelations.fromIssueId, y.id), eq(issueRelations.toIssueId, x.id))
            )
          )
        )
      expect(duplicateRows).toHaveLength(1)
      expect(duplicateRows[0]).toMatchObject({
        id: duplicate.id,
        type: "duplicate_of",
        fromIssueId: x.id,
        toIssueId: y.id,
      })
    })
  }

  it("migration guard reports conflicting unordered pairs without deleting them", async () => {
    const migration = await readFile(
      new URL("../../../packages/db/drizzle/0009_relation_unordered_inbox_cleanup.sql", import.meta.url),
      "utf8"
    )
    const guard = migration
      .split("--> statement-breakpoint")
      .map((part) => part.trim())
      .find((part) => part.includes("RAISE EXCEPTION 'Cannot add unordered relation index"))
    expect(guard).toBeDefined()

    const x = await api.as(alice).issues.create({ project: "REL", title: "Conflict X" })
    const y = await api.as(alice).issues.create({ project: "REL", title: "Conflict Y" })
    let caught: unknown
    const run = api.db.transaction(async (tx) => {
      await tx.execute(sql`drop index bord.issue_relations_unordered`)
      await tx.insert(issueRelations).values([
        { type: "relates_to", fromIssueId: x.id, toIssueId: y.id, createdByUserId: alice.id },
        { type: "relates_to", fromIssueId: y.id, toIssueId: x.id, createdByUserId: alice.id },
      ])
      try {
        await tx.transaction(async (savepoint) => {
          await savepoint.execute(sql.raw(guard!))
        })
      } catch (error) {
        caught = error
      }
      const rows = await tx
        .select()
        .from(issueRelations)
        .where(
          and(
            eq(issueRelations.type, "relates_to"),
            or(
              and(eq(issueRelations.fromIssueId, x.id), eq(issueRelations.toIssueId, y.id)),
              and(eq(issueRelations.fromIssueId, y.id), eq(issueRelations.toIssueId, x.id))
            )
          )
        )
      expect(rows).toHaveLength(2)
      tx.rollback()
    })
    await expect(run).rejects.toBeInstanceOf(TransactionRollbackError)
    const error = caught as { message?: string; cause?: { message?: string } } | undefined
    expect(`${error?.cause?.message ?? ""} ${error?.message ?? ""}`).toMatch(/conflicting blocks\/relates_to pair/)
  })
})
