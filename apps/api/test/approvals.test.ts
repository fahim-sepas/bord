import { projects, tasks, users } from "@bord/db"
import { eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

/** `GET /api/v1/approvals`: gated agent tasks across live projects. */
let api: TestApi
let admin: Awaited<ReturnType<TestApi["user"]>>
let person: Awaited<ReturnType<TestApi["user"]>>
let claude: string

beforeAll(async () => {
  api = await startApi()
  admin = await api.user("approvalsadmin", "admin")
  person = await api.user("approvalsperson")
  claude = await api.agentKey(admin, "claude")
  for (const [key, name] of [
    ["APR", "Approvals"],
    ["APR2", "Approvals two"],
    ["APRX", "Approvals archived"],
  ] as const) {
    await api.as(admin).projects.create({ key, name, requireAgentTaskApproval: true })
  }
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, ["APR", "APR2", "APRX"]))
  await api?.db.delete(users).where(inArray(users.username, ["approvalsadmin", "approvalsperson"]))
  await api?.stop()
})

const agent = () => api.asAgent(claude)

describe("approvals", () => {
  it("lists an agent's gated task with its issue, and counts it on the issue", async () => {
    const issue = await api.as(person).issues.create({ project: "APR", title: "Gated work", state: "todo" })
    const { task } = await agent().tasks.create(issue.id, { text: "Do the gated thing" })
    expect(task).toMatchObject({ state: "blocked", awaitingApproval: true })
    const [row] = await api.db.select().from(tasks).where(eq(tasks.id, task.id))
    expect(row).toMatchObject({ state: "blocked", blockedKind: "approval", claimActor: null, claimUntil: null, tokenHash: null })

    const listed = await api.as(person).approvals.list()
    expect(listed.items).toEqual([
      {
        task: expect.objectContaining({ id: task.id, awaitingApproval: true, issueId: issue.id }),
        issue: {
          id: issue.id,
          key: issue.key,
          title: "Gated work",
          projectId: issue.projectId,
          projectKey: "APR",
        },
      },
    ])

    const withCounts = await api.as(person).issues.get(issue.key)
    expect(withCounts.taskCounts).toEqual({ total: 1, completed: 0, blocked: 1, awaitingApproval: 1 })
  })

  it("filters by project, and an agent may not call it", async () => {
    expect((await api.as(person).approvals.list({ project: "APR2" })).items).toEqual([])
    expect((await api.as(person).approvals.list({ project: "APR" })).items).not.toEqual([])
    await expect(agent().approvals.list()).rejects.toMatchObject({ status: 403 })
  })

  it("drops a task when a person approves or cancels it", async () => {
    const approvedIssue = await api.as(person).issues.create({ project: "APR", title: "Approve me" })
    const approved = (await agent().tasks.create(approvedIssue.id, { text: "hold for approval" })).task
    expect((await api.as(person).approvals.list()).items.map((i) => i.task.id)).toContain(approved.id)
    expect((await api.as(person).tasks.approve(approved.id)).state).toBe("ready")
    expect((await api.as(person).approvals.list()).items.map((i) => i.task.id)).not.toContain(approved.id)
    const [approvedRow] = await api.db.select().from(tasks).where(eq(tasks.id, approved.id))
    expect(approvedRow).toMatchObject({ state: "ready", blockedKind: null, blockedReason: null, epoch: 0 })
    const timeline = await api.as(person).timeline.get(approvedIssue.key)
    expect(timeline.items.some((entry) => entry.kind === "task_event" && entry.taskId === approved.id && entry.state === "ready")).toBe(true)

    const canceledIssue = await api.as(person).issues.create({ project: "APR", title: "Cancel me" })
    const canceled = (await agent().tasks.create(canceledIssue.id, { text: "hold then cancel" })).task
    expect((await api.as(person).approvals.list()).items.map((i) => i.task.id)).toContain(canceled.id)
    expect((await api.as(person).tasks.cancel(canceled.id, { reason: "not needed" })).state).toBe("canceled")
    expect((await api.as(person).approvals.list()).items.map((i) => i.task.id)).not.toContain(canceled.id)
    const [canceledRow] = await api.db.select().from(tasks).where(eq(tasks.id, canceled.id))
    expect(canceledRow).toMatchObject({ state: "canceled", reason: "not needed", blockedKind: null })
  })

  it("leaves out an archived project's tasks, even when asked for it", async () => {
    const issue = await api.as(person).issues.create({ project: "APRX", title: "Archived work" })
    const { task } = await agent().tasks.create(issue.id, { text: "hidden after archive" })
    await api.as(admin).projects.update("APRX", { archived: true })

    expect((await api.as(person).approvals.list()).items.map((i) => i.task.id)).not.toContain(task.id)
    expect((await api.as(person).approvals.list({ project: "APRX" })).items).toEqual([])

    await api.as(admin).projects.update("APRX", { archived: false })
  })

  it("sorts oldest first and pages with the cursor", async () => {
    const first = (await agent().tasks.create((await api.as(person).issues.create({ project: "APR", title: "One" })).id, {
      text: "first",
    })).task
    const second = (await agent().tasks.create((await api.as(person).issues.create({ project: "APR2", title: "Two" })).id, {
      text: "second",
    })).task

    const all = await api.as(person).approvals.list()
    const ids = all.items.map((i) => i.task.id)
    expect(ids).toContain(first.id)
    expect(ids).toContain(second.id)
    expect(
      all.items.every((item, i) => i === 0 || Date.parse(all.items[i - 1]!.task.createdAt) <= Date.parse(item.task.createdAt))
    ).toBe(true)

    const page = await api.as(person).approvals.list({ limit: 1 })
    expect(page.items).toHaveLength(1)
    expect(page.nextCursor).not.toBeNull()
    const rest = await api.as(person).approvals.list({ limit: 1, cursor: page.nextCursor! })
    expect([page.items[0]!.task.id, ...rest.items.map((i) => i.task.id)]).toEqual(ids.slice(0, 2))
  })
})
