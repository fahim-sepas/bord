import type { Task } from "@bord/contracts"
import { projects, users } from "@bord/db"
import { inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { computeDownstreamCounts } from "../src/services/pulse.ts"
import { startApi, type TestApi } from "./harness.ts"

function stubTask(id: string, needs: string[] = [], state: Task["state"] = "ready"): Task {
  return {
    id,
    issueId: "01901234-5678-7000-8000-000000000001",
    text: `Task ${id}`,
    state,
    labels: [],
    createdBy: null,
    assignedTo: null,
    needs,
    claim: null,
    blocked: null,
    result: null,
    reason: null,
    awaitingApproval: false,
    createdAt: "2026-12-06T00:00:00.000Z",
    updatedAt: "2026-12-06T00:00:00.000Z",
  }
}

describe("computeDownstreamCounts", () => {
  it("counts transitive open dependents and ignores completed/canceled tasks", () => {
    const counts = computeDownstreamCounts([
      stubTask("1", [], "blocked"),
      stubTask("2", ["1"], "waiting"),
      stubTask("3", ["2"], "waiting"),
      stubTask("4", ["1"], "completed"),
      stubTask("5", ["1"], "canceled"),
    ])
    expect(counts.get("1")).toBe(2)
    expect(counts.get("2")).toBe(1)
    expect(counts.get("3")).toBe(0)
  })

  it("handles cycles safely without looping", () => {
    const counts = computeDownstreamCounts([
      stubTask("1", ["2"], "waiting"),
      stubTask("2", ["1"], "waiting"),
    ])
    expect(counts.get("1")).toBe(1)
    expect(counts.get("2")).toBe(1)
  })
})

let api: TestApi
let admin: Awaited<ReturnType<TestApi["user"]>>
let person: Awaited<ReturnType<TestApi["user"]>>
let claude: string

beforeAll(async () => {
  api = await startApi()
  admin = await api.user("pulseadmin", "admin")
  person = await api.user("pulseperson")
  claude = await api.agentKey(admin, "claude")
  await api.as(admin).projects.create({
    key: "PLS",
    name: "Pulse test",
    requireAgentTaskApproval: true,
  })
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, ["PLS", "PLSA", "PLSC", "PLSF"]))
  await api?.db.delete(users).where(inArray(users.username, ["pulseadmin", "pulseperson"]))
  await api?.stop()
})

describe("GET /api/v1/pulse", () => {
  it("aggregates attention items ranked by kind and leverage, active agent leases, and ready queue", async () => {
    const issue = await api.as(person).issues.create({
      project: "PLS",
      title: "Pulse coordination",
      state: "todo",
      priority: "high",
    })

    // Human creates task A (ready) and task B (waits on A), then agent claims A and blocks it with a question
    const a = (await api.as(person).tasks.create(issue.id, { text: "Design API schema" })).task
    await api.as(person).tasks.create(issue.id, { text: "Implement handlers", needs: [a.id] })
    const claimed = await api.asAgent(claude).tasks.claim(a.id, {})
    await api.asAgent(claude).tasks.block(a.id, {
      epoch: claimed.epoch,
      token: claimed.token,
      question: "Should pulse include archived projects?",
    })

    // Agent also proposes a gated task -> awaiting approval
    const gated = (
      await api.asAgent(claude).tasks.create(issue.id, { text: "Add extra telemetry" })
    ).task

    // Another issue is in_review waiting for human sign-off
    const reviewIssue = await api.as(person).issues.create({
      project: "PLS",
      title: "Ready for human review",
      state: "in_review",
    })

    const pulse = await api.as(person).pulse.get({ project: "PLS" })

    expect(pulse.summary.blockedQuestions).toBeGreaterThanOrEqual(1)
    expect(pulse.summary.awaitingApproval).toBeGreaterThanOrEqual(1)
    expect(pulse.summary.readyReview).toBeGreaterThanOrEqual(1)

    const kinds = pulse.attention.map((item) => item.kind)
    expect(kinds.indexOf("question")).toBeLessThan(kinds.indexOf("approval"))
    expect(kinds.indexOf("approval")).toBeLessThan(kinds.indexOf("review"))

    const qItem = pulse.attention.find((i) => i.id === `question:${a.id}`)
    expect(qItem).toMatchObject({
      kind: "question",
      leverage: 1,
      issue: expect.objectContaining({ key: issue.key }),
    })

    expect(pulse.attention.some((i) => i.id === `approval:${gated.id}`)).toBe(true)
    expect(pulse.attention.some((i) => i.id === `review:${reviewIssue.id}`)).toBe(true)
  })

  it("attributes human-created tasks worked by an agent via lastActor and tracks real updatedAt", async () => {
    await api.as(admin).projects.create({
      key: "PLSA",
      name: "Pulse attribution",
    })
    const issue = await api.as(person).issues.create({
      project: "PLSA",
      title: "Agent attribution",
      state: "todo",
    })

    const tComplete = (await api.as(person).tasks.create(issue.id, { text: "Complete me" })).task
    const tBlock = (await api.as(person).tasks.create(issue.id, { text: "Block me" })).task
    const tFail = (await api.as(person).tasks.create(issue.id, { text: "Fail me" })).task

    // Ensure task transition timestamps are strictly later than creation timestamps
    await new Promise((resolve) => setTimeout(resolve, 25))

    const c1 = await api.asAgent(claude).tasks.claim(tComplete.id, {})
    await api.asAgent(claude).tasks.complete(tComplete.id, {
      epoch: c1.epoch,
      token: c1.token,
      result: "All tests pass",
    })

    const c2 = await api.asAgent(claude).tasks.claim(tBlock.id, {})
    await api.asAgent(claude).tasks.block(tBlock.id, {
      epoch: c2.epoch,
      token: c2.token,
      question: "Use Redis or Postgres?",
    })

    const c3 = await api.asAgent(claude).tasks.claim(tFail.id, {})
    await api.asAgent(claude).tasks.fail(tFail.id, {
      epoch: c3.epoch,
      token: c3.token,
      reason: "Missing staging credentials",
    })

    const listed = await api.as(person).tasks.list(issue.id)
    for (const id of [tComplete.id, tBlock.id, tFail.id]) {
      const found = listed.items.find((t) => t.id === id)
      expect(found).toBeDefined()
      expect(found!.createdBy).toMatchObject({ kind: "user", username: "pulseperson" })
      expect(found!.lastActor).toMatchObject({ kind: "agent", agentName: "claude" })
      expect(Date.parse(found!.updatedAt)).toBeGreaterThan(Date.parse(found!.createdAt))
    }

    const pulse = await api.as(person).pulse.get({ project: "PLSA" })
    const agent = pulse.agents.find(
      (a) => a.actor.kind === "agent" && a.actor.agentName === "claude"
    )
    expect(agent).toBeDefined()
    expect(agent!.completedCount).toBe(1)
    expect(agent!.blockedCount).toBe(1)
    expect(agent!.failedCount).toBe(1)

    const qItem = pulse.attention.find((i) => i.id === `question:${tBlock.id}`)
    const fItem = pulse.attention.find((i) => i.id === `failed:${tFail.id}`)
    expect(qItem?.task?.lastActor).toMatchObject({ kind: "agent", agentName: "claude" })
    expect(fItem?.task?.lastActor).toMatchObject({ kind: "agent", agentName: "claude" })
  })

  it("excludes closed (done/canceled) issues from open pulse summary counts", async () => {
    await api.as(admin).projects.create({
      key: "PLSC",
      name: "Pulse closed issues",
      requireAgentTaskApproval: true,
    })

    const doneIssue = await api.as(person).issues.create({
      project: "PLSC",
      title: "Closed done issue",
      state: "todo",
    })
    const canceledIssue = await api.as(person).issues.create({
      project: "PLSC",
      title: "Closed canceled issue",
      state: "todo",
    })

    // Populate tasks in every state across both issues before closing them
    const readyT = (await api.as(person).tasks.create(doneIssue.id, { text: "Ready task" })).task
    await api.as(person).tasks.create(doneIssue.id, { text: "Waiting task", needs: [readyT.id] })

    const claimedT = (await api.as(person).tasks.create(doneIssue.id, { text: "Claimed task" })).task
    await api.asAgent(claude).tasks.claim(claimedT.id, {})

    const completedT = (await api.as(person).tasks.create(doneIssue.id, { text: "Completed task" })).task
    const compClaim = await api.asAgent(claude).tasks.claim(completedT.id, {})
    await api.asAgent(claude).tasks.complete(completedT.id, {
      epoch: compClaim.epoch,
      token: compClaim.token,
      result: "Done",
    })

    const blockedT = (await api.as(person).tasks.create(canceledIssue.id, { text: "Blocked task" })).task
    const blkClaim = await api.asAgent(claude).tasks.claim(blockedT.id, {})
    await api.asAgent(claude).tasks.block(blockedT.id, {
      epoch: blkClaim.epoch,
      token: blkClaim.token,
      question: "Still needed?",
    })

    await api.asAgent(claude).tasks.create(canceledIssue.id, { text: "Gated task" })

    const failedT = (await api.as(person).tasks.create(canceledIssue.id, { text: "Failed task" })).task
    const failClaim = await api.asAgent(claude).tasks.claim(failedT.id, {})
    await api.asAgent(claude).tasks.fail(failedT.id, {
      epoch: failClaim.epoch,
      token: failClaim.token,
      reason: "Boom",
    })

    // Close both issues
    await api.as(person).issues.update(doneIssue.id, { state: "done" })
    await api.as(person).issues.update(canceledIssue.id, { state: "canceled" })

    const pulse = await api.as(person).pulse.get({ project: "PLSC" })
    expect(pulse.summary.activeLeases).toBe(0)
    expect(pulse.summary.blockedQuestions).toBe(0)
    expect(pulse.summary.awaitingApproval).toBe(0)
    expect(pulse.summary.failedTasks).toBe(0)
    expect(pulse.summary.readyTasks).toBe(0)
    expect(pulse.summary.waitingTasks).toBe(0)
    expect(pulse.summary.readyReview).toBe(0)
    expect(pulse.summary.completedTasks).toBe(1)
    expect(pulse.attention).toEqual([])
    expect(pulse.readyQueue).toEqual([])
  })

  it("removes failed tasks from pulse attention once dismissed/canceled", async () => {
    await api.as(admin).projects.create({
      key: "PLSF",
      name: "Pulse failed dismiss",
    })
    const issue = await api.as(person).issues.create({
      project: "PLSF",
      title: "Recoverable failure",
      state: "todo",
    })

    const failed = (await api.as(person).tasks.create(issue.id, { text: "Run flaky step" })).task
    const claim = await api.asAgent(claude).tasks.claim(failed.id, {})
    await api.asAgent(claude).tasks.fail(failed.id, {
      epoch: claim.epoch,
      token: claim.token,
      reason: "Timeout contacting service",
    })

    const before = await api.as(person).pulse.get({ project: "PLSF" })
    expect(before.summary.failedTasks).toBe(1)
    expect(before.attention.some((i) => i.id === `failed:${failed.id}`)).toBe(true)

    const canceled = await api.as(person).tasks.cancel(failed.id, {
      reason: "Dismissed in Focus Mode",
    })
    expect(canceled.state).toBe("canceled")

    const after = await api.as(person).pulse.get({ project: "PLSF" })
    expect(after.summary.failedTasks).toBe(0)
    expect(after.attention.some((i) => i.id === `failed:${failed.id}`)).toBe(false)
  })
})
