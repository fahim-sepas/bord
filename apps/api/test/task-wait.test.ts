import type { Issue } from "@bord/contracts"
import type { UserRow } from "@bord/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let alice: UserRow
let claudeKey: string
let issue: Issue

beforeAll(async () => {
  api = await startApi()
  const ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "WAIT", name: "Waiting" })
  issue = await api.as(alice).issues.create({ project: "WAIT", title: "Ask me" })
})

afterAll(async () => {
  await api?.stop()
})

describe("waiting on a task", () => {
  it("holds while the task is blocked, and answers with the person's reply when it's unblocked", async () => {
    const agent = api.asAgent(claudeKey)
    const { task } = await agent.tasks.create(issue.key, { text: "Pick a limit" })
    const claim = await agent.tasks.claim(task.id)
    await agent.tasks.block(task.id, { question: "Per-user or per-IP?", epoch: claim.epoch, token: claim.token })

    const started = Date.now()
    const waiting = agent.tasks.wait(task.id, { timeout: 20 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    await api.as(alice).tasks.unblock(task.id, { answer: "Per-user, 60/min" })

    const result = await waiting
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(result).toMatchObject({ changed: true, reason: "state" })
    expect(result.task.state).not.toBe("blocked")
    expect(result.replies.at(-1)).toMatchObject({ body: "Per-user, 60/min", author: { kind: "user", username: "alice" } })
  })

  it("answers at the timeout when nothing changes", async () => {
    const { task } = await api.as(alice).tasks.create(issue.key, { text: "Nobody touches this" })
    const started = Date.now()
    const result = await api.asAgent(claudeKey).tasks.wait(task.id, { timeout: 1 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
    expect(result).toMatchObject({ changed: false, reason: "timeout", task: { id: task.id, state: "ready" }, replies: [], comments: [] })
  })

  it("waits out a given state, answering at once when the task is already past it", async () => {
    const { task } = await api.as(alice).tasks.create(issue.key, { text: "Already ready" })
    const result = await api.asAgent(claudeKey).tasks.wait(task.id, { while: "blocked", timeout: 30 })
    expect(result).toMatchObject({ changed: true, reason: "state", task: { state: "ready" } })
  })

  it("wakes on a person's comment on the issue, though the task stays blocked", async () => {
    const agent = api.asAgent(claudeKey)
    const { task } = await agent.tasks.create(issue.key, { text: "Choose a name" })
    await agent.tasks.block(task.id, { question: "foo or bar?" })
    const waiting = agent.tasks.wait(task.id, { timeout: 20 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    await agent.comments.create(issue.key, { body: "my own note doesn't count" })
    await api.as(alice).comments.create(issue.key, { body: "bar, please" })
    const result = await waiting
    expect(result).toMatchObject({ changed: false, reason: "reply", task: { state: "blocked" } })
    expect(result.comments.map((c) => c.body)).toEqual(["bar, please"])
  })

  it("404s for a task that isn't there", async () => {
    await expect(api.asAgent(claudeKey).tasks.wait("999999", { timeout: 1 })).rejects.toMatchObject({ status: 404 })
  })
})
