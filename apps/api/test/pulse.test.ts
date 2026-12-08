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
  await api?.db.delete(projects).where(inArray(projects.key, ["PLS"]))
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
})
