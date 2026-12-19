import { projects, tasks } from "@bord/db"
import { eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: Awaited<ReturnType<TestApi["user"]>>
let alice: Awaited<ReturnType<TestApi["user"]>>

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  await api.as(ronin).projects.create({ key: "CNT", name: "Counts" })
})

afterAll(async () => {
  // The test database is shared by every file: leave no issues behind.
  await api?.db.delete(projects).where(inArray(projects.key, ["CNT"]))
  await api?.stop()
})

describe("issue taskCounts", () => {
  it("counts live tasks in both list and get, leaving canceled ones out", async () => {
    const issue = await api.as(alice).issues.create({ project: "CNT", title: "Show progress", state: "todo" })
    expect(issue.taskCounts).toEqual({ total: 0, completed: 0, blocked: 0, awaitingApproval: 0 })

    const first = await api.as(alice).tasks.create(issue.key, { text: "First" })
    const second = await api.as(alice).tasks.create(issue.key, { text: "Second" })
    await api.as(alice).tasks.create(issue.key, { text: "Third" })

    const claim = await api.as(alice).tasks.claim(first.task.id, {})
    await api.as(alice).tasks.complete(first.task.id, {
      epoch: claim.epoch,
      token: claim.token,
      result: "done",
    })
    await api.as(alice).tasks.cancel(second.task.id, { reason: "not needed" })

    const expected = { total: 2, completed: 1, blocked: 0, awaitingApproval: 0 }
    expect((await api.as(alice).issues.get(issue.key)).taskCounts).toEqual(expected)
    expect((await api.as(alice).issues.get(issue.id)).taskCounts).toEqual(expected)

    const list = await api.as(alice).issues.list({ project: ["CNT"] })
    expect(list.items.find((item) => item.id === issue.id)?.taskCounts).toEqual(expected)
  })

  it("counts blocked tasks and groups every issue in a project from one read", async () => {
    const issue = await api.as(alice).issues.create({ project: "CNT", title: "Blocked work", state: "todo" })
    const { task } = await api.as(alice).tasks.create(issue.key, { text: "Needs an answer" })
    const claim = await api.as(alice).tasks.claim(task.id, {})
    await api.as(alice).tasks.block(task.id, {
      question: "Which database?",
      epoch: claim.epoch,
      token: claim.token,
    })

    expect((await api.as(alice).issues.get(issue.key)).taskCounts).toEqual({ total: 1, completed: 0, blocked: 1, awaitingApproval: 0 })
    const list = await api.as(alice).issues.list({ project: ["CNT"], sort: "created_asc" })
    expect(list.items.map((item) => [item.title, item.taskCounts])).toEqual([
      ["Show progress", { total: 2, completed: 1, blocked: 0, awaitingApproval: 0 }],
      ["Blocked work", { total: 1, completed: 0, blocked: 1, awaitingApproval: 0 }],
    ])
  })

  it("derives counts from native task rows, treating a lapsed claim as ready", async () => {
    const issue = await api.as(alice).issues.create({ project: "CNT", title: "Lapsed claim", state: "todo" })
    const other = await api.as(alice).issues.create({ project: "CNT", title: "No tasks" })
    const { task } = await api.as(alice).tasks.create(issue.key, { text: "Slow work" })
    const claim = await api.as(alice).tasks.claim(task.id, { lease: 60 })
    expect(claim.task.state).toBe("claimed")

    // Expire the claim directly in the native row; no worker sweep runs.
    await api.db.update(tasks).set({ claimUntil: new Date(Date.now() - 60_000) }).where(eq(tasks.id, task.id))
    expect((await api.as(alice).issues.get(issue.key)).taskCounts).toEqual({
      total: 1,
      completed: 0,
      blocked: 0,
      awaitingApproval: 0,
    })
    expect((await api.as(alice).issues.get(other.key)).taskCounts).toEqual({
      total: 0,
      completed: 0,
      blocked: 0,
      awaitingApproval: 0,
    })
  })
})
