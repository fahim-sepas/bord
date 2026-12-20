import type { Issue, IssueListQuery, IssueSort, Page } from "@bord/contracts"
import { issues, projects } from "@bord/db"
import { eq, inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

const PROJECT_KEYS = [
  "PAGU",
  "PAGC",
  "PAGA",
  "PAGP",
  "PAGD",
  "PAGM",
  "PAGN",
  "PAGX",
  "PAGY",
  "PAGT",
  "PAGS",
  "PAGQ",
  "PAGR",
] as const
const SORTS: IssueSort[] = ["updated_desc", "created_desc", "created_asc", "priority", "due_date", "manual"]

let api: TestApi
let ronin: Awaited<ReturnType<TestApi["user"]>>
let alice: Awaited<ReturnType<TestApi["user"]>>
const projectIds = new Map<string, string>()
const numbers = new Map<string, number>()
let nextId = 50_000

type IssueClient = ReturnType<TestApi["as"]>

/** A uuid-shaped id whose lexicographic order matches the number. */
function id(n: number) {
  return `019a0000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`
}

function encode(payload: unknown) {
  return Buffer.from(JSON.stringify(payload)).toString("base64url")
}

async function setTimes(issueId: string, createdAt: string, updatedAt = createdAt) {
  await api.db
    .update(issues)
    .set({
      createdAt: sql`${createdAt}::timestamptz`,
      updatedAt: sql`${updatedAt}::timestamptz`,
    })
    .where(eq(issues.id, issueId))
}

type SeedOptions = {
  id?: string
  title?: string
  priority?: Issue["priority"]
  dueDate?: string | null
  rank?: string
  state?: Issue["state"]
  labels?: string[]
  assigneeUserId?: string | null
  createdAt?: string
  updatedAt?: string
}

async function seed(project: string, options: SeedOptions = {}) {
  const projectId = projectIds.get(project)!
  const number = (numbers.get(project) ?? 0) + 1
  numbers.set(project, number)
  const issueId = options.id ?? id(nextId++)
  const [row] = await api.db
    .insert(issues)
    .values({
      id: issueId,
      projectId,
      number,
      title: options.title ?? `${project}-${number}`,
      priority: options.priority ?? "none",
      state: options.state ?? "backlog",
      labels: options.labels ?? [],
      assigneeUserId: options.assigneeUserId ?? null,
      dueDate: options.dueDate ?? null,
      rank: options.rank ?? `k${String(number).padStart(4, "0")}`,
      createdByUserId: ronin.id,
    })
    .returning()
  if (options.createdAt || options.updatedAt) {
    const created = options.createdAt ?? options.updatedAt!
    const updated = options.updatedAt ?? options.createdAt!
    await setTimes(issueId, created, updated)
  }
  return row!
}

async function collectPages(client: IssueClient, query: IssueListQuery, limit: number, firstCursor?: string) {
  const pages: Page<Issue>[] = []
  let cursor = firstCursor
  for (let i = 0; i < 100; i++) {
    const page = await client.issues.list({ ...query, limit, ...(cursor ? { cursor } : {}) })
    pages.push(page)
    if (!page.nextCursor) return pages
    cursor = page.nextCursor
  }
  throw new Error("pagination did not terminate")
}

/** Walks every page at `limit`, checking against the unpaged order and no duplicates. */
async function expectCompletePaging(client: IssueClient, query: IssueListQuery, limit = 1) {
  const pages = await collectPages(client, query, limit)
  for (const page of pages) expect(page.items.length).toBeLessThanOrEqual(limit)
  const items = pages.flatMap((page) => page.items)
  expect(new Set(items.map((item) => item.id)).size).toBe(items.length)
  const full = await client.issues.list({ ...query, limit: 200 })
  expect(items.map((item) => item.id)).toEqual(full.items.map((item) => item.id))
  return items
}

async function expectBadCursor(client: IssueClient, query: IssueListQuery) {
  await expect(client.issues.list(query)).rejects.toMatchObject({ status: 400, code: "bad_request" })
}

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  for (const key of PROJECT_KEYS) {
    const project = await api.as(ronin).projects.create({ key, name: key })
    projectIds.set(key, project.id)
  }
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, [...PROJECT_KEYS]))
  await api?.stop()
})

describe("issue keyset pagination", () => {
  it("pages updated_desc across equal timestamps, microseconds and a deleted anchor", async () => {
    const q = { project: ["PAGU"], sort: "updated_desc" as const }
    const t456 = "2026-03-01 10:00:00.123456+00"
    const a = await seed("PAGU", { id: id(11001), updatedAt: t456 })
    const b = await seed("PAGU", { id: id(11002), updatedAt: t456 })
    const c = await seed("PAGU", { id: id(11003), updatedAt: "2026-03-01 10:00:00.123455+00" })
    const d = await seed("PAGU", { id: id(11004), updatedAt: t456 })
    const e = await seed("PAGU", { id: id(11005), updatedAt: "2026-03-01 10:00:00.123457+00" })

    expect((await expectCompletePaging(api.as(ronin), q)).map((item) => item.id)).toEqual([
      e.id,
      d.id,
      b.id,
      a.id,
      c.id,
    ])

    const page1 = await api.as(ronin).issues.list({ ...q, limit: 2 })
    expect(page1.items.map((item) => item.id)).toEqual([e.id, d.id])
    const cursor = page1.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, d.id))

    // Same timestamp but a larger id sorts before the cursor; an older row sorts after it.
    const atAnchor = await seed("PAGU", { id: id(11008), updatedAt: t456 })
    const afterAnchor = await seed("PAGU", { id: id(11009), updatedAt: "2026-03-01 10:00:00.123400+00" })
    const rest = (await collectPages(api.as(ronin), q, 2, cursor)).flatMap((page) => page.items)
    expect(rest.map((item) => item.id)).toEqual([b.id, a.id, c.id, afterAnchor.id])
    expect(rest.map((item) => item.id)).not.toContain(atAnchor.id)
  })

  it("pages created_desc across ties, microseconds and an insert/delete at the anchor", async () => {
    const q = { project: ["PAGC"], sort: "created_desc" as const }
    const t3 = "2026-04-02 08:09:10.000003+00"
    const a = await seed("PAGC", { id: id(21001), createdAt: t3 })
    const b = await seed("PAGC", { id: id(21002), createdAt: t3 })
    const c = await seed("PAGC", { id: id(21003), createdAt: "2026-04-02 08:09:10.000002+00" })
    const d = await seed("PAGC", { id: id(21004), createdAt: t3 })
    const e = await seed("PAGC", { id: id(21005), createdAt: "2026-04-02 08:09:10.000004+00" })

    expect((await expectCompletePaging(api.as(ronin), q)).map((item) => item.id)).toEqual([
      e.id,
      d.id,
      b.id,
      a.id,
      c.id,
    ])

    const page1 = await api.as(ronin).issues.list({ ...q, limit: 2 })
    const cursor = page1.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, d.id))
    const atAnchor = await seed("PAGC", { id: id(21008), createdAt: t3 })
    const afterAnchor = await seed("PAGC", { id: id(21009), createdAt: "2026-04-02 08:09:10.000001+00" })
    const rest = (await collectPages(api.as(ronin), q, 2, cursor)).flatMap((page) => page.items)
    expect(rest.map((item) => item.id)).toEqual([b.id, a.id, c.id, afterAnchor.id])
    expect(rest.map((item) => item.id)).not.toContain(atAnchor.id)
  })

  it("pages created_asc across ties, microseconds and both sides of a deleted anchor", async () => {
    const q = { project: ["PAGA"], sort: "created_asc" as const }
    const t3 = "2026-05-03 09:10:11.000003+00"
    const a = await seed("PAGA", { id: id(31001), createdAt: t3 })
    const b = await seed("PAGA", { id: id(31002), createdAt: t3 })
    const c = await seed("PAGA", { id: id(31003), createdAt: "2026-05-03 09:10:11.000002+00" })
    const d = await seed("PAGA", { id: id(31004), createdAt: t3 })
    const e = await seed("PAGA", { id: id(31005), createdAt: "2026-05-03 09:10:11.000004+00" })

    expect((await expectCompletePaging(api.as(ronin), q)).map((item) => item.id)).toEqual([
      c.id,
      a.id,
      b.id,
      d.id,
      e.id,
    ])

    const page1 = await api.as(ronin).issues.list({ ...q, limit: 2 })
    expect(page1.items.map((item) => item.id)).toEqual([c.id, a.id])
    const cursor = page1.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, a.id))

    // At the anchor's timestamp with a smaller id sorts before the cursor;
    // older and same-timestamp-with-larger-id rows sort after it.
    const beforeAtAnchor = await seed("PAGA", { id: id(30_500), createdAt: t3 })
    const beforeOlder = await seed("PAGA", { id: id(31008), createdAt: "2026-05-03 09:10:11.000001+00" })
    const afterAtTie = await seed("PAGA", { id: id(31009), createdAt: t3 })
    const rest = (await collectPages(api.as(ronin), q, 2, cursor)).flatMap((page) => page.items)
    expect(rest.map((item) => item.id)).toEqual([b.id, d.id, afterAtTie.id, e.id])
    expect(rest.map((item) => item.id)).not.toContain(beforeAtAnchor.id)
    expect(rest.map((item) => item.id)).not.toContain(beforeOlder.id)
  })

  it("pages priority by numeric rank then updated_desc and id desc", async () => {
    const q = { project: ["PAGP"], sort: "priority" as const }
    const t1 = "2026-06-04 11:12:13.000001+00"
    const a = await seed("PAGP", { id: id(41001), priority: "urgent", updatedAt: t1 })
    const b = await seed("PAGP", { id: id(41002), priority: "urgent", updatedAt: t1 })
    const c = await seed("PAGP", { id: id(41003), priority: "high", updatedAt: t1 })
    const d = await seed("PAGP", { id: id(41004), priority: "medium", updatedAt: "2026-06-04 11:12:13.000010+00" })
    const e = await seed("PAGP", { id: id(41005), priority: "low", updatedAt: t1 })
    const f = await seed("PAGP", { id: id(41006), priority: "none", updatedAt: t1 })
    const g = await seed("PAGP", { id: id(41007), priority: "urgent", updatedAt: "2026-06-04 11:12:13.000002+00" })

    expect((await expectCompletePaging(api.as(ronin), q)).map((item) => item.id)).toEqual([
      g.id,
      b.id,
      a.id,
      c.id,
      d.id,
      e.id,
      f.id,
    ])

    const page1 = await api.as(ronin).issues.list({ ...q, limit: 2 })
    expect(page1.items.map((item) => item.id)).toEqual([g.id, b.id])
    const cursor = page1.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, b.id))
    const atAnchor = await seed("PAGP", { id: id(41008), priority: "urgent", updatedAt: t1 })
    const afterAnchor = await seed("PAGP", {
      id: id(41009),
      priority: "urgent",
      updatedAt: "2026-06-04 11:12:13.000000+00",
    })
    const rest = (await collectPages(api.as(ronin), q, 2, cursor)).flatMap((page) => page.items)
    expect(rest.map((item) => item.id)).toEqual([
      a.id,
      afterAnchor.id,
      c.id,
      d.id,
      e.id,
      f.id,
    ])
    expect(rest.map((item) => item.id)).not.toContain(atAnchor.id)
  })

  it("pages due_date with nulls last, date ties, and null-boundary inserts/deletes", async () => {
    const q = { project: ["PAGD"], sort: "due_date" as const }
    const jan15 = "2026-01-15"
    const a = await seed("PAGD", { id: id(51001), dueDate: jan15 })
    const b = await seed("PAGD", { id: id(51002), dueDate: null })
    const c = await seed("PAGD", { id: id(51003), dueDate: jan15 })
    const d = await seed("PAGD", { id: id(51004), dueDate: "2026-02-01" })
    const e = await seed("PAGD", { id: id(51005), dueDate: null })
    const f = await seed("PAGD", { id: id(51006), dueDate: "2026-01-01" })

    expect((await expectCompletePaging(api.as(ronin), q)).map((item) => item.id)).toEqual([
      f.id,
      c.id,
      a.id,
      d.id,
      e.id,
      b.id,
    ])

    const page1 = await api.as(ronin).issues.list({ ...q, limit: 4 })
    expect(page1.items.map((item) => item.id)).toEqual([f.id, c.id, a.id, d.id])
    const cursor = page1.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, d.id))

    // Same date with a larger id is before the cursor; a later date and nulls are after it.
    const atAnchor = await seed("PAGD", { id: id(51008), dueDate: "2026-02-01" })
    const laterDate = await seed("PAGD", { id: id(51009), dueDate: "2026-03-01" })
    const nullAfter = await seed("PAGD", { id: id(51010), dueDate: null })
    const rest = (await collectPages(api.as(ronin), q, 2, cursor)).flatMap((page) => page.items)
    expect(rest.map((item) => item.id)).toEqual([laterDate.id, nullAfter.id, e.id, b.id])
    expect(rest.map((item) => item.id)).not.toContain(atAnchor.id)

    // Deleting a null anchor still continues inside the null group by id desc.
    const nullPage = await api.as(ronin).issues.list({ ...q, limit: 7 })
    expect(nullPage.items.map((item) => item.id)).toEqual([
      f.id,
      c.id,
      a.id,
      atAnchor.id,
      laterDate.id,
      nullAfter.id,
      e.id,
    ])
    const nullCursor = nullPage.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, e.id))
    const beforeNull = await seed("PAGD", { id: id(51011), dueDate: null })
    const afterNull = await seed("PAGD", { id: id(51_000), dueDate: null })
    const nullRest = (await collectPages(api.as(ronin), q, 1, nullCursor)).flatMap((page) => page.items)
    expect(nullRest.map((item) => item.id)).toEqual([b.id, afterNull.id])
    expect(nullRest.map((item) => item.id)).not.toContain(beforeNull.id)
  })

  it("pages manual by COLLATE C rank and id asc, including cross-project rank ties", async () => {
    const q = { project: ["PAGM", "PAGN"], sort: "manual" as const }
    const a = await seed("PAGM", { id: id(61001), rank: "a" })
    const b = await seed("PAGM", { id: id(61002), rank: "B" })
    const c = await seed("PAGM", { id: id(61003), rank: "a!" })
    const d = await seed("PAGM", { id: id(61004), rank: "1" })
    const e = await seed("PAGM", { id: id(61005), rank: "b" })
    const tie = await seed("PAGN", { id: id(62001), rank: "a" })

    expect((await expectCompletePaging(api.as(ronin), q)).map((item) => item.id)).toEqual([
      d.id,
      b.id,
      a.id,
      tie.id,
      c.id,
      e.id,
    ])

    const page1 = await api.as(ronin).issues.list({ ...q, limit: 2 })
    expect(page1.items.map((item) => item.id)).toEqual([d.id, b.id])
    const cursor = page1.nextCursor!
    await api.db.delete(issues).where(eq(issues.id, b.id))

    // Rank "A" sorts before the cursor; rank "B" with a larger id sorts after it.
    const beforeAnchor = await seed("PAGN", { id: id(62005), rank: "A" })
    const atAnchorAfter = await seed("PAGM", { id: id(61008), rank: "B" })
    const rest = (await collectPages(api.as(ronin), q, 2, cursor)).flatMap((page) => page.items)
    expect(rest.map((item) => item.id)).toEqual([atAnchorAfter.id, a.id, tie.id, c.id, e.id])
    expect(rest.map((item) => item.id)).not.toContain(beforeAnchor.id)
  })

  it("keeps project scope, assignee filters and full paging under every sort", async () => {
    const x1 = await seed("PAGX", {
      id: id(71001),
      priority: "urgent",
      dueDate: "2026-01-01",
      rank: "a",
      state: "todo",
      labels: ["team=x"],
      assigneeUserId: alice.id,
      createdAt: "2026-07-01 00:00:01.000002+00",
      updatedAt: "2026-07-02 00:00:01.000002+00",
    })
    const x2 = await seed("PAGX", {
      id: id(71002),
      priority: "low",
      dueDate: null,
      rank: "b",
      state: "todo",
      labels: ["team=x"],
      assigneeUserId: ronin.id,
      createdAt: "2026-07-01 00:00:01.000001+00",
      updatedAt: "2026-07-02 00:00:01.000001+00",
    })
    const x3 = await seed("PAGX", {
      id: id(71003),
      priority: "none",
      dueDate: "2026-02-01",
      rank: "c",
      state: "backlog",
      labels: ["team=y"],
      assigneeUserId: alice.id,
      createdAt: "2026-07-01 00:00:01.000003+00",
      updatedAt: "2026-07-02 00:00:01.000003+00",
    })
    const y1 = await seed("PAGY", {
      id: id(72001),
      priority: "urgent",
      dueDate: "2026-01-01",
      rank: "a",
      state: "todo",
      labels: ["team=x"],
      assigneeUserId: alice.id,
      createdAt: "2026-07-01 00:00:02.000001+00",
      updatedAt: "2026-07-02 00:00:02.000001+00",
    })
    await seed("PAGY", {
      id: id(72002),
      priority: "high",
      dueDate: null,
      rank: "b",
      state: "todo",
      labels: ["team=x"],
      assigneeUserId: ronin.id,
      createdAt: "2026-07-01 00:00:02.000002+00",
      updatedAt: "2026-07-02 00:00:02.000002+00",
    })

    const xId = projectIds.get("PAGX")!
    const xIds = [x1.id, x2.id, x3.id].sort()
    const aliceXIds = [x1.id, x3.id].sort()
    const scopedKey = await api.agentKey(ronin, "pag-scoped", xId)
    const scoped = api.asAgent(scopedKey)
    const person = api.as(ronin)

    const scopedResults: Array<{ sort: IssueSort; ids: string[]; leaked: string[]; projectIds: string[] }> = []
    const personResults: Array<{ sort: IssueSort; ids: string[] }> = []
    const assigneeResults: Array<{ sort: IssueSort; ids: string[] }> = []
    for (const sort of SORTS) {
      const agentItems = await expectCompletePaging(scoped, { sort }, 1)
      scopedResults.push({
        sort,
        ids: agentItems.map((item) => item.id).sort(),
        leaked: agentItems.filter((item) => item.id === y1.id).map((item) => item.id),
        projectIds: [...new Set(agentItems.map((item) => item.projectId))],
      })

      const personItems = await expectCompletePaging(person, { project: ["PAGX"], sort }, 1)
      personResults.push({ sort, ids: personItems.map((item) => item.id).sort() })

      const aliceItems = await expectCompletePaging(
        api.as(alice),
        { project: ["PAGX"], assignee: ["me"], sort },
        1
      )
      assigneeResults.push({ sort, ids: aliceItems.map((item) => item.id).sort() })
    }

    expect(scopedResults).toEqual(
      SORTS.map((sort) => ({ sort, ids: xIds, leaked: [], projectIds: [xId] }))
    )
    expect(personResults).toEqual(SORTS.map((sort) => ({ sort, ids: xIds })))
    expect(assigneeResults).toEqual(SORTS.map((sort) => ({ sort, ids: aliceXIds })))
  })

  it("keeps other filters, limits and aggregate task counts intact across pages and sorts", async () => {
    const a = await api.as(ronin).issues.create({
      project: "PAGT",
      title: "Counted A",
      state: "todo",
      labels: ["area=page"],
    })
    const b = await api.as(ronin).issues.create({
      project: "PAGT",
      title: "Counted B",
      state: "todo",
      labels: ["area=page"],
    })
    const c = await api.as(ronin).issues.create({
      project: "PAGT",
      title: "Filtered out",
      state: "backlog",
      labels: ["area=other"],
    })

    const firstTask = await api.as(ronin).tasks.create(a.key, { text: "First" })
    await api.as(ronin).tasks.create(b.key, { text: "Second" })
    const claim = await api.as(ronin).tasks.claim(firstTask.task.id, {})
    await api.as(ronin).tasks.complete(firstTask.task.id, {
      epoch: claim.epoch,
      token: claim.token,
      result: "done",
    })

    const counts = new Map([
      [a.id, { total: 1, completed: 1, blocked: 0, awaitingApproval: 0 }],
      [b.id, { total: 1, completed: 0, blocked: 0, awaitingApproval: 0 }],
      [c.id, { total: 0, completed: 0, blocked: 0, awaitingApproval: 0 }],
    ])
    const client = api.as(ronin)

    const taskResults: Array<{ sort: IssueSort; counts: unknown[] }> = []
    const filterResults: Array<{ sort: IssueSort; ids: string[] }> = []
    for (const sort of SORTS) {
      const pages = await collectPages(client, { project: ["PAGT"], sort }, 1)
      const items = pages.flatMap((page) => page.items)
      expect(items).toHaveLength(3)
      taskResults.push({
        sort,
        counts: items.map((item) => item.taskCounts),
      })

      const filtered = await expectCompletePaging(
        client,
        { project: ["PAGT"], state: ["todo", "in_review"], label: ["area=page"], sort },
        1
      )
      filterResults.push({ sort, ids: filtered.map((item) => item.id).sort() })
    }

    const expectedCounts = [a.id, b.id, c.id].map((issueId) => counts.get(issueId))
    expect(taskResults).toEqual(
      SORTS.map((sort) => ({
        sort,
        counts: expect.arrayContaining(expectedCounts) as unknown,
      }))
    )
    expect(filterResults).toEqual(
      SORTS.map((sort) => ({ sort, ids: [a.id, b.id].sort() }))
    )
  })

  it("finds an exact lower-case issue key through q alongside full-text search, scoped to filters", async () => {
    const first = await seed("PAGQ", {
      id: id(91001),
      title: "First opaque item",
      createdAt: "2026-08-01 00:00:01+00",
    })
    const second = await seed("PAGQ", {
      id: id(91002),
      title: "Second opaque item",
      createdAt: "2026-08-01 00:00:02+00",
    })
    const third = await seed("PAGQ", {
      id: id(91003),
      title: "Third opaque item",
      createdAt: "2026-08-01 00:00:03+00",
    })
    const target = await seed("PAGQ", {
      id: id(91004),
      title: "No key words here",
      createdAt: "2026-08-01 00:00:04+00",
    })
    const other = await seed("PAGR", {
      id: id(92001),
      title: "Other project issue",
      createdAt: "2026-08-01 00:00:01+00",
    })
    const client = api.as(ronin)

    expect(target.number).toBe(4)
    expect(target.title).not.toContain("PAGQ-4")
    const firstPage = await client.issues.list({
      project: ["PAGQ"],
      sort: "created_asc",
      limit: 2,
    })
    expect(firstPage.items.map((item) => item.id)).toEqual([first.id, second.id])

    expect(
      (await client.issues.list({ project: ["PAGQ"], q: "Third" })).items.map((item) => item.id)
    ).toEqual([third.id])
    expect(
      (await client.issues.list({ project: ["PAGQ"], q: "pagq-4" })).items.map((item) => item.id)
    ).toEqual([target.id])
    expect(
      (await client.issues.list({ project: ["PAGQ"], q: "pagq-4", state: ["done"] })).items
    ).toEqual([])
    expect((await client.issues.list({ project: ["PAGR"], q: "pagq-4" })).items).toEqual([])
    expect(
      (await client.issues.list({ project: ["PAGR"], q: "pagr-1" })).items.map((item) => item.id)
    ).toEqual([other.id])

    for (const suffix of ["9999999999999999999999999999999999999999", "2147483648"]) {
      const huge = await client.issues.list({ project: ["PAGQ"], q: `pagq-${suffix}` })
      expect(huge.items).toEqual([])
      expect(huge.nextCursor).toBeNull()
    }
  })

  it("rejects malformed cursors and cursors for a different sort", async () => {
    await seed("PAGS", {
      id: id(81001),
      priority: "urgent",
      dueDate: "2026-06-01",
      rank: "a",
      updatedAt: "2026-06-01 12:00:00.123456+00",
    })
    await seed("PAGS", {
      id: id(81002),
      priority: "low",
      dueDate: null,
      rank: "b",
      updatedAt: "2026-06-01 12:00:00.123457+00",
    })
    const client = api.as(ronin)

    for (const from of SORTS) {
      const page = await client.issues.list({ project: ["PAGS"], sort: from, limit: 1 })
      expect(page.nextCursor).not.toBeNull()
      for (const to of SORTS) {
        if (to === from) continue
        await expectBadCursor(client, {
          project: ["PAGS"],
          sort: to,
          limit: 1,
          cursor: page.nextCursor!,
        })
      }
    }

    const ts = "2026-06-01 12:00:00.123456+00"
    const validId = id(81001)
    const generic = [
      "not-a-cursor",
      "abc=",
      `${encode({ v: 1, sort: "updated_desc", t: ts, id: validId })}!`,
      encode({ v: 2, sort: "updated_desc", t: ts, id: validId }),
      encode({ v: 1, sort: "updated_desc", t: ts, id: validId, extra: true }),
      encode({ o: 0 }),
      Buffer.from("{not json").toString("base64url"),
    ]
    const invalidKeys: Record<IssueSort, unknown[]> = {
      updated_desc: [
        { v: 1, sort: "updated_desc", t: "2026-02-30 12:00:00+00", id: validId },
        { v: 1, sort: "updated_desc", t: "2026-06-01 12:00:00.1234567+00", id: validId },
        { v: 1, sort: "updated_desc", t: "2026-06-01 12:00:00", id: validId },
        { v: 1, sort: "updated_desc", t: ts, id: "not-a-uuid" },
        { v: 1, sort: "updated_desc", t: ts },
      ],
      created_desc: [
        { v: 1, sort: "created_desc", t: "0000-01-01 00:00:00+00", id: validId },
        { v: 1, sort: "created_desc", t: ts, id: 42 },
        { v: 1, sort: "created_desc", id: validId },
      ],
      created_asc: [
        { v: 1, sort: "created_asc", t: "2026-01-01 24:00:00+00", id: validId },
        { v: 1, sort: "created_asc", t: ts, id: "018f0000-0000-7000-8000-00000000000g" },
        { v: 1, sort: "created_asc", t: ts, id: validId, p: 0 },
      ],
      priority: [
        { v: 1, sort: "priority", p: "high", t: ts, id: validId },
        { v: 1, sort: "priority", p: 5, t: ts, id: validId },
        { v: 1, sort: "priority", p: -1, t: ts, id: validId },
        { v: 1, sort: "priority", p: 1.5, t: ts, id: validId },
        { v: 1, sort: "priority", t: ts, id: validId },
        { v: 1, sort: "priority", p: 1, t: "bad", id: validId },
        { v: 1, sort: "priority", p: 1, t: ts, id: "bad" },
      ],
      due_date: [
        { v: 1, sort: "due_date", d: "2026-02-30", id: validId },
        { v: 1, sort: "due_date", d: "2026-2-3", id: validId },
        { v: 1, sort: "due_date", d: "0000-01-01", id: validId },
        { v: 1, sort: "due_date", d: 20260101, id: validId },
        { v: 1, sort: "due_date", id: validId },
        { v: 1, sort: "due_date", d: "2026-01-01", id: "bad" },
      ],
      manual: [
        { v: 1, sort: "manual", r: "", id: validId },
        { v: 1, sort: "manual", r: 42, id: validId },
        { v: 1, sort: "manual", r: "x".repeat(1025), id: validId },
        { v: 1, sort: "manual", r: "a\0b", id: validId },
        { v: 1, sort: "manual", id: validId },
        { v: 1, sort: "manual", r: "a", id: "bad" },
      ],
    }

    for (const sort of SORTS) {
      for (const cursor of [...generic, ...invalidKeys[sort].map(encode)]) {
        await expectBadCursor(client, { project: ["PAGS"], sort, limit: 1, cursor })
      }
    }
  })
})
