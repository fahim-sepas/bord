import { projects, users } from "@bord/db"
import { inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let admin: Awaited<ReturnType<TestApi["user"]>>
let person: Awaited<ReturnType<TestApi["user"]>>
let other: Awaited<ReturnType<TestApi["user"]>>
let scopedKey: string

const UUID = (n: number) => `01930000-0000-7000-8000-${String(n).padStart(12, "0")}`

beforeAll(async () => {
  api = await startApi()
  admin = await api.user("paginationadmin", "admin")
  person = await api.user("paginationuser")
  other = await api.user("paginationother")
  await api.as(admin).projects.create({ key: "PAG", name: "Pagination" })
  await api.as(admin).projects.create({ key: "PGA", name: "Pagination approvals", requireAgentTaskApproval: true })
  await api.as(admin).projects.create({ key: "PGB", name: "Pagination other" })
  const pag = await api.as(admin).projects.get("PAG")
  scopedKey = await api.agentKey(person, "pagination-agent", pag.id)
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, ["PAG", "PGA", "PGB"]))
  await api?.db.delete(users).where(inArray(users.username, ["paginationadmin", "paginationuser", "paginationother"]))
  await api?.stop()
})

async function insertTask(row: {
  id: string
  issueId: string
  text: string
  state: string
  createdAt: string
  blockedKind?: string | null
  blockedReason?: string | null
}) {
  await api.db.execute(sql`
    insert into bord.tasks
      (id, issue_id, text, state, blocked_kind, blocked_reason, created_at, updated_at)
    values (
      ${row.id}, ${row.issueId}::uuid, ${row.text}, ${row.state},
      ${row.blockedKind ?? null}, ${row.blockedReason ?? null},
      ${row.createdAt}::timestamptz, ${row.createdAt}::timestamptz
    )
  `)
}

async function insertInboxItem(row: {
  id: string
  userId: string
  sourceEventId: number | null
  kind: string
  issueId: string
  summary: string
  createdAt: string
}) {
  await api.db.execute(sql`
    insert into bord.inbox_items
      (id, user_id, source_event_id, kind, issue_id, summary, created_at)
    values (
      ${row.id}::uuid, ${row.userId}::uuid, ${row.sourceEventId}::bigint,
      ${row.kind}::bord.inbox_kind, ${row.issueId}::uuid,
      ${row.summary}, ${row.createdAt}::timestamptz
    )
  `)
}

describe("task and approval pagination", () => {
  it("pages tasks by exact microsecond created_at and numeric id tie-breaker", async () => {
    const issue = await api.as(admin).issues.create({ project: "PAG", title: "Task paging" })
    const tied = "2026-03-01 10:00:00.123456+00"
    const rows = [
      { id: "970000000000000010", createdAt: tied },
      { id: "970000000000000009", createdAt: tied },
      { id: "970000000000000002", createdAt: tied },
      { id: "970000000000000100", createdAt: "2026-03-01 10:00:00.123457+00" },
    ]
    for (const [index, row] of rows.entries()) {
      await insertTask({
        id: row.id,
        issueId: issue.id,
        text: `task ${index}`,
        state: "ready",
        createdAt: row.createdAt,
      })
    }

    const expected = [
      "970000000000000002",
      "970000000000000009",
      "970000000000000010",
      "970000000000000100",
    ]
    const all = await api.as(admin).tasks.list(issue.key)
    expect(all.items.map((task) => task.id)).toEqual(expected)

    const seen: string[] = []
    let cursor: string | null = null
    for (;;) {
      const page = await api.as(admin).tasks.list(issue.key, { limit: 1, cursor: cursor ?? undefined })
      seen.push(...page.items.map((task) => task.id))
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(seen).toEqual(expected)
  })

  it("keeps filters on task pages and rejects malformed or mismatched cursors", async () => {
    const issueA = await api.as(admin).issues.create({ project: "PAG", title: "Task cursor A" })
    const issueB = await api.as(admin).issues.create({ project: "PAG", title: "Task cursor B" })
    await insertTask({
      id: "970000000000000301",
      issueId: issueA.id,
      text: "ready a",
      state: "ready",
      createdAt: "2026-03-02 10:00:00.000001+00",
    })
    await insertTask({
      id: "970000000000000302",
      issueId: issueA.id,
      text: "ready b",
      state: "ready",
      createdAt: "2026-03-02 10:00:00.000002+00",
    })
    await insertTask({
      id: "970000000000000303",
      issueId: issueA.id,
      text: "done c",
      state: "completed",
      createdAt: "2026-03-02 10:00:00.000003+00",
    })
    await insertTask({
      id: "970000000000000304",
      issueId: issueB.id,
      text: "other issue",
      state: "ready",
      createdAt: "2026-03-02 10:00:00.000004+00",
    })

    const first = await api.as(admin).tasks.list(issueA.key, { state: ["ready"], limit: 1 })
    expect(first.items.map((task) => task.id)).toEqual(["970000000000000301"])
    expect(first.nextCursor).not.toBeNull()
    const second = await api.as(admin).tasks.list(issueA.key, {
      state: ["ready"],
      limit: 1,
      cursor: first.nextCursor!,
    })
    expect(second.items.map((task) => task.id)).toEqual(["970000000000000302"])
    expect(second.nextCursor).toBeNull()

    await expect(api.as(admin).tasks.list(issueB.key, { cursor: first.nextCursor! })).rejects.toMatchObject({
      status: 400,
    })
    await expect(api.as(admin).tasks.list(issueA.key, { cursor: "garbage" })).rejects.toMatchObject({ status: 400 })
    const offsetCursor = Buffer.from(JSON.stringify({ o: 1 })).toString("base64url")
    await expect(api.as(admin).tasks.list(issueA.key, { cursor: offsetCursor })).rejects.toMatchObject({
      status: 400,
    })
    const decoded = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8")) as Record<string, unknown>
    for (const tampered of [
      { ...decoded, v: 1 },
      { ...decoded, taskId: "not-numeric" },
      { ...decoded, createdAt: "not-a-timestamp" },
      { ...decoded, createdAt: "2026-02-30 10:00:00+00" },
      { ...decoded, createdAt: "2026-03-02 10:00:00\u0000+00" },
      { ...decoded, extra: true },
    ]) {
      const cursor = Buffer.from(JSON.stringify(tampered)).toString("base64url")
      await expect(api.as(admin).tasks.list(issueA.key, { cursor })).rejects.toMatchObject({ status: 400 })
    }
  })

  it("pages pending approvals when earlier rows are resolved and keeps the project scope", async () => {
    const issueA = await api.as(admin).issues.create({ project: "PGA", title: "Approval paging A" })
    const issueB = await api.as(admin).issues.create({ project: "PGB", title: "Approval paging B" })
    const ids = ["970000000000000401", "970000000000000402", "970000000000000403"]
    for (const [index, id] of ids.entries()) {
      await insertTask({
        id,
        issueId: issueA.id,
        text: `approval ${index}`,
        state: "blocked",
        blockedKind: "approval",
        blockedReason: "waiting for a person",
        createdAt: `2026-05-01 09:00:00.00000${index + 1}+00`,
      })
    }
    await insertTask({
      id: "970000000000000400",
      issueId: issueB.id,
      text: "other project approval",
      state: "blocked",
      blockedKind: "approval",
      blockedReason: "waiting for a person",
      createdAt: "2026-05-01 08:00:00.000000+00",
    })

    const first = await api.as(admin).approvals.list({ project: "PGA", limit: 1 })
    expect(first.items.map((item) => item.task.id)).toEqual([ids[0]])
    expect(first.nextCursor).not.toBeNull()

    expect((await api.as(admin).tasks.approve(ids[0]!)).state).toBe("ready")

    const second = await api.as(admin).approvals.list({
      project: "PGA",
      limit: 1,
      cursor: first.nextCursor!,
    })
    expect(second.items.map((item) => item.task.id)).toEqual([ids[1]])
    expect(second.items[0]!.issue.projectKey).toBe("PGA")
    expect(second.nextCursor).not.toBeNull()

    expect((await api.as(admin).tasks.approve(ids[1]!)).state).toBe("ready")
    const third = await api.as(admin).approvals.list({
      project: "PGA",
      limit: 1,
      cursor: second.nextCursor!,
    })
    expect(third.items.map((item) => item.task.id)).toEqual([ids[2]])
    expect(third.nextCursor).toBeNull()

    await expect(
      api.as(admin).approvals.list({ project: "PGB", limit: 1, cursor: first.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
    await expect(api.as(admin).approvals.list({ project: "PGA", cursor: "garbage" })).rejects.toMatchObject({
      status: 400,
    })
    const offsetCursor = Buffer.from(JSON.stringify({ o: 1 })).toString("base64url")
    await expect(
      api.as(admin).approvals.list({ project: "PGA", cursor: offsetCursor })
    ).rejects.toMatchObject({ status: 400 })
  })
})

describe("timeline pagination", () => {
  it("defaults ascending and pages newest-first with a backward cursor", async () => {
    const issue = await api.as(admin).issues.create({ project: "PAG", title: "Timeline paging" })
    for (let i = 0; i < 5; i++) {
      await api.as(admin).comments.create(issue.key, { body: `entry ${i}` })
    }

    const asc = await api.as(admin).timeline.get(issue.key)
    const explicitAsc = await api.as(admin).timeline.get(issue.key, { order: "asc" })
    expect(asc.items).toEqual(explicitAsc.items)
    const expectedDesc = [...asc.items].reverse()

    const firstDesc = await api.as(admin).timeline.get(issue.key, { order: "desc", limit: 2 })
    expect(firstDesc.items.map((entry) => entry.id)).toEqual(expectedDesc.slice(0, 2).map((entry) => entry.id))
    expect(firstDesc.nextCursor).not.toBeNull()

    const collected: typeof asc.items = []
    let cursor: string | null = null
    for (;;) {
      const page = await api.as(admin).timeline.get(issue.key, {
        order: "desc",
        limit: 2,
        cursor: cursor ?? undefined,
      })
      collected.push(...page.items)
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(collected.map((entry) => entry.id)).toEqual(expectedDesc.map((entry) => entry.id))

    const ascFirst = await api.as(admin).timeline.get(issue.key, { limit: 2 })
    expect(ascFirst.nextCursor).not.toBeNull()
    await expect(
      api.as(admin).timeline.get(issue.key, { order: "desc", cursor: ascFirst.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      api.as(admin).timeline.get(issue.key, { order: "asc", cursor: firstDesc.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      api.as(admin).timeline.get(issue.key, { cursor: firstDesc.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      api.as(admin).timeline.get(issue.key, { order: "desc", cursor: "garbage" })
    ).rejects.toMatchObject({ status: 400 })
    const oldV1 = Buffer.from(JSON.stringify({ v: 1, p: 1 })).toString("base64url")
    await expect(
      api.as(admin).timeline.get(issue.key, { order: "desc", cursor: oldV1 })
    ).rejects.toMatchObject({ status: 400 })
    const descRecord = JSON.parse(
      Buffer.from(firstDesc.nextCursor!, "base64url").toString("utf8")
    ) as Record<string, unknown>
    for (const tampered of [
      { ...descRecord, p: Number.MAX_SAFE_INTEGER + 1 },
      { ...descRecord, p: -1 },
      { ...descRecord, order: "sideways" },
      { ...descRecord, issueId: `${issue.id}\u0000` },
    ]) {
      const bad = Buffer.from(JSON.stringify(tampered)).toString("base64url")
      await expect(
        api.as(admin).timeline.get(issue.key, { order: "desc", cursor: bad })
      ).rejects.toMatchObject({ status: 400 })
    }

    const otherIssue = await api.as(admin).issues.create({ project: "PAG", title: "Other timeline" })
    await expect(
      api.as(admin).timeline.get(otherIssue.key, { order: "desc", cursor: firstDesc.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })

    const badOrder = await api.request(`/api/v1/issues/${issue.key}/timeline?order=sideways`, {
      headers: { "x-bord-user": admin.id },
    })
    expect(badOrder.status).toBe(400)
  })

  it("keeps scoped agents out of other projects' timelines", async () => {
    const issue = await api.as(admin).issues.create({ project: "PGB", title: "Private timeline" })
    await expect(
      api.asAgent(scopedKey).timeline.get(issue.key, { order: "desc" })
    ).rejects.toMatchObject({ status: 404 })
  })
})

describe("inbox pagination", () => {
  it("pages with microsecond created_at, nullable source events NULLS FIRST and UUID ties", async () => {
    const issuePag = await api.as(admin).issues.create({ project: "PAG", title: "Inbox PAG" })
    const issuePgb = await api.as(admin).issues.create({ project: "PGB", title: "Inbox PGB" })
    const tied = "2026-04-01 12:00:00.123456+00"
    const rows = [
      {
        id: UUID(7),
        userId: person.id,
        sourceEventId: null,
        kind: "assigned",
        issueId: issuePag.id,
        summary: "micro-older",
        createdAt: "2026-04-01 12:00:00.123455+00",
      },
      {
        id: UUID(3),
        userId: person.id,
        sourceEventId: null,
        kind: "assigned",
        issueId: issuePag.id,
        summary: "tie-null-high",
        createdAt: tied,
      },
      {
        id: UUID(1),
        userId: person.id,
        sourceEventId: null,
        kind: "mentioned",
        issueId: issuePag.id,
        summary: "tie-null-low",
        createdAt: tied,
      },
      {
        id: UUID(2),
        userId: person.id,
        sourceEventId: 5,
        kind: "assigned",
        issueId: issuePag.id,
        summary: "tie-event-5-low",
        createdAt: tied,
      },
      {
        id: UUID(4),
        userId: person.id,
        sourceEventId: 5,
        kind: "mentioned",
        issueId: issuePag.id,
        summary: "tie-event-5-high",
        createdAt: tied,
      },
      {
        id: UUID(5),
        userId: person.id,
        sourceEventId: 9,
        kind: "needs_input",
        issueId: issuePag.id,
        summary: "tie-event-9",
        createdAt: tied,
      },
      {
        id: UUID(6),
        userId: person.id,
        sourceEventId: null,
        kind: "commented",
        issueId: issuePag.id,
        summary: "micro-newer",
        createdAt: "2026-04-01 12:00:00.123457+00",
      },
      {
        id: UUID(10),
        userId: person.id,
        sourceEventId: null,
        kind: "state_changed",
        issueId: issuePgb.id,
        summary: "other project",
        createdAt: "2026-04-01 12:00:00.123458+00",
      },
      {
        id: UUID(20),
        userId: other.id,
        sourceEventId: null,
        kind: "commented",
        issueId: issuePag.id,
        summary: "other user",
        createdAt: tied,
      },
    ]
    for (const row of rows) await insertInboxItem(row)

    const pagExpected = [UUID(6), UUID(3), UUID(1), UUID(5), UUID(4), UUID(2), UUID(7)]
    const all = await api.as(person).inbox.list({ limit: 100 })
    expect(all.items.map((item) => item.id)).toEqual([UUID(10), ...pagExpected])
    expect(all.items.some((item) => item.id === UUID(20))).toBe(false)

    const collected: string[] = []
    let cursor: string | null = null
    for (;;) {
      const page = await api.asAgent(scopedKey).inbox.list({ limit: 1, cursor: cursor ?? undefined })
      collected.push(...page.items.map((item) => item.id))
      cursor = page.nextCursor
      if (!cursor) break
    }
    expect(collected).toEqual(pagExpected)

    const agentFirst = await api.asAgent(scopedKey).inbox.list({ limit: 2 })
    const personFirst = await api.as(person).inbox.list({ limit: 2 })
    expect(agentFirst.nextCursor).not.toBeNull()
    expect(personFirst.nextCursor).not.toBeNull()
    await expect(
      api.as(person).inbox.list({ limit: 1, cursor: agentFirst.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
    await expect(
      api.asAgent(scopedKey).inbox.list({ limit: 1, cursor: personFirst.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
    await expect(api.as(person).inbox.list({ cursor: "garbage" })).rejects.toMatchObject({ status: 400 })
    const offsetCursor = Buffer.from(JSON.stringify({ o: 1 })).toString("base64url")
    await expect(api.as(person).inbox.list({ cursor: offsetCursor })).rejects.toMatchObject({ status: 400 })
    const decoded = JSON.parse(
      Buffer.from(personFirst.nextCursor!, "base64url").toString("utf8")
    ) as Record<string, unknown>
    for (const tampered of [
      { ...decoded, v: 1 },
      { ...decoded, sourceEventId: "5" },
      { ...decoded, sourceEventId: Number.MAX_SAFE_INTEGER + 1 },
      { ...decoded, id: "not-a-uuid" },
      { ...decoded, createdAt: "2026-02-30 12:00:00+00" },
      { ...decoded, createdAt: "2026-04-01 12:00:00.123456\u0000+00" },
      { ...decoded, extra: true },
    ]) {
      const bad = Buffer.from(JSON.stringify(tampered)).toString("base64url")
      await expect(api.as(person).inbox.list({ cursor: bad })).rejects.toMatchObject({ status: 400 })
    }

    await api.as(person).inbox.markRead({ ids: [UUID(1)] })
    const unreadExpected = pagExpected.filter((id) => id !== UUID(1))
    const unreadSeen: string[] = []
    let unreadCursor: string | null = null
    for (;;) {
      const page = await api.asAgent(scopedKey).inbox.list({
        unread: true,
        limit: 2,
        cursor: unreadCursor ?? undefined,
      })
      unreadSeen.push(...page.items.map((item) => item.id))
      unreadCursor = page.nextCursor
      if (!unreadCursor) break
    }
    expect(unreadSeen).toEqual(unreadExpected)
    const unreadFirst = await api.asAgent(scopedKey).inbox.list({ unread: true, limit: 1 })
    await expect(
      api.asAgent(scopedKey).inbox.list({ limit: 1, cursor: unreadFirst.nextCursor! })
    ).rejects.toMatchObject({ status: 400 })
  })
})
