import type { BordClient } from "@bord/sdk"
import { projects, users } from "@bord/db"
import { inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

const PROJECT_KEYS = ["PSM", "PSL", "PSA", "PSE", "PS2", "PS3", "PSN"]

let api: TestApi
let admin: Awaited<ReturnType<TestApi["user"]>>
let person: Awaited<ReturnType<TestApi["user"]>>
let claude: string

const personClient = () => api.as(person)
const agentClient = () => api.asAgent(claude)

/** Runs both Pulse endpoints for the same scope and checks their contract. */
async function comparePulse(client: BordClient, query: { project?: string } = {}) {
  const summary = await client.pulse.summary(query)
  const pulse = await client.pulse.get(query)
  expect(summary.summary).toEqual(pulse.summary)
  expect(summary.attentionCount).toBe(
    summary.summary.blockedQuestions +
      summary.summary.awaitingApproval +
      summary.summary.failedTasks +
      summary.summary.readyReview
  )
  expect(summary.attentionCount).toBe(pulse.attention.length)
  expect(Number.isNaN(Date.parse(summary.generatedAt))).toBe(false)
  return summary
}

beforeAll(async () => {
  api = await startApi()
  admin = await api.user("pulsesummaryadmin", "admin")
  person = await api.user("pulsesummaryperson")
  claude = await api.agentKey(admin, "pulse-summary-agent")
  for (const [key, name, requireAgentTaskApproval] of [
    ["PSM", "Pulse summary main", true],
    ["PSL", "Pulse summary leases", false],
    ["PSA", "Pulse summary archives", false],
    ["PSE", "Pulse summary empty", false],
    ["PS2", "Pulse summary scope two", false],
    ["PS3", "Pulse summary scope three", false],
    ["PSN", "Pulse summary null block kind", true],
  ] as const) {
    await api.as(admin).projects.create({ key, name, requireAgentTaskApproval })
  }
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, PROJECT_KEYS))
  await api?.db
    .delete(users)
    .where(inArray(users.username, ["pulsesummaryadmin", "pulsesummaryperson"]))
  await api?.stop()
})

describe("GET /api/v1/pulse/summary", () => {
  it("matches full pulse across task states, approvals, reviews, closed issues and deletions", async () => {
    const issue = await api.as(person).issues.create({
      project: "PSM",
      title: "All task states",
      state: "todo",
    })
    const ready = (await api.as(person).tasks.create(issue.id, { text: "Ready work" })).task
    await api.as(person).tasks.create(issue.id, { text: "Waiting work", needs: [ready.id] })

    const claimed = (await api.as(person).tasks.create(issue.id, { text: "Claimed work" })).task
    await agentClient().tasks.claim(claimed.id, { lease: 120 })

    const question = (await api.as(person).tasks.create(issue.id, { text: "Needs an answer" })).task
    const questionClaim = await agentClient().tasks.claim(question.id, {})
    await agentClient().tasks.block(question.id, {
      epoch: questionClaim.epoch,
      token: questionClaim.token,
      question: "Which option?",
    })

    const failed = (await api.as(person).tasks.create(issue.id, { text: "Fails" })).task
    const failedClaim = await agentClient().tasks.claim(failed.id, {})
    await agentClient().tasks.fail(failed.id, {
      epoch: failedClaim.epoch,
      token: failedClaim.token,
      reason: "Boom",
    })

    const completed = (await api.as(person).tasks.create(issue.id, { text: "Done" })).task
    const completedClaim = await agentClient().tasks.claim(completed.id, {})
    await agentClient().tasks.complete(completed.id, {
      epoch: completedClaim.epoch,
      token: completedClaim.token,
      result: "Verified",
    })

    const canceled = (await api.as(person).tasks.create(issue.id, { text: "Canceled" })).task
    await api.as(person).tasks.cancel(canceled.id, { reason: "Not needed" })

    const gated = (await agentClient().tasks.create(issue.id, { text: "Gated work" })).task

    // Review counts even without any tasks.
    await api.as(person).issues.create({
      project: "PSM",
      title: "Review without tasks",
      state: "in_review",
    })

    // Closed issues only contribute completed tasks.
    const closed = await api.as(person).issues.create({
      project: "PSM",
      title: "Closed with tasks",
      state: "todo",
    })
    await api.as(person).tasks.create(closed.id, { text: "Closed ready" })
    const closedClaimed = (await api.as(person).tasks.create(closed.id, { text: "Closed claimed" })).task
    await agentClient().tasks.claim(closedClaimed.id, {})
    const closedCompletedTask = (
      await api.as(person).tasks.create(closed.id, { text: "Closed completed" })
    ).task
    const closedCompleteClaim = await agentClient().tasks.claim(closedCompletedTask.id, {})
    await agentClient().tasks.complete(closedCompletedTask.id, {
      epoch: closedCompleteClaim.epoch,
      token: closedCompleteClaim.token,
      result: "Done before closing",
    })
    await api.as(person).issues.update(closed.id, { state: "done" })

    const summary = await comparePulse(personClient(), { project: "PSM" })
    expect(summary.summary).toEqual({
      activeLeases: 1,
      blockedQuestions: 1,
      awaitingApproval: 1,
      readyReview: 1,
      failedTasks: 1,
      readyTasks: 1,
      waitingTasks: 1,
      completedTasks: 2,
      autonomyPercent: 57,
    })
    expect(summary.attentionCount).toBe(4)

    // Approving the gated task moves it from approvals to ready.
    await api.as(person).tasks.approve(gated.id)
    const approved = await comparePulse(personClient(), { project: "PSM" })
    expect(approved.summary.awaitingApproval).toBe(0)
    expect(approved.summary.readyTasks).toBe(2)

    // Hard-deleting an issue removes its tasks from every summary count.
    const doomed = await api.as(person).issues.create({
      project: "PSM",
      title: "Deleted later",
      state: "todo",
    })
    const doomedFailed = (await api.as(person).tasks.create(doomed.id, { text: "Will fail" })).task
    const doomedClaim = await agentClient().tasks.claim(doomedFailed.id, {})
    await agentClient().tasks.fail(doomedFailed.id, {
      epoch: doomedClaim.epoch,
      token: doomedClaim.token,
      reason: "Will be deleted",
    })
    const doomedCompleted = (await api.as(person).tasks.create(doomed.id, { text: "Will finish" })).task
    const doomedCompleteClaim = await agentClient().tasks.claim(doomedCompleted.id, {})
    await agentClient().tasks.complete(doomedCompleted.id, {
      epoch: doomedCompleteClaim.epoch,
      token: doomedCompleteClaim.token,
      result: "Done",
    })
    const beforeDelete = await comparePulse(personClient(), { project: "PSM" })
    await api.as(admin).issues.delete(doomed.id)
    const afterDelete = await comparePulse(personClient(), { project: "PSM" })
    expect(afterDelete.summary.failedTasks).toBe(beforeDelete.summary.failedTasks - 1)
    expect(afterDelete.summary.completedTasks).toBe(beforeDelete.summary.completedTasks - 1)
  })


  it("counts a null-kind blocked task as a question beside an approval on the same issue", async () => {
    const issue = await api.as(person).issues.create({
      project: "PSN",
      title: "Blocked kinds",
      state: "todo",
    })
    const legacy = (await api.as(person).tasks.create(issue.id, { text: "Legacy blocked" })).task
    await api.db.execute(sql`
      update bord.tasks
      set state = 'blocked', blocked_kind = null, blocked_reason = 'Needs a decision'
      where id = ${legacy.id}
    `)
    const approval = (await agentClient().tasks.create(issue.id, { text: "Approval gated" })).task

    const summary = await comparePulse(personClient(), { project: "PSN" })
    expect(summary.summary).toEqual({
      activeLeases: 0,
      blockedQuestions: 1,
      awaitingApproval: 1,
      readyReview: 0,
      failedTasks: 0,
      readyTasks: 0,
      waitingTasks: 0,
      completedTasks: 0,
      autonomyPercent: 0,
    })
    expect(summary.attentionCount).toBe(2)

    await api.as(person).tasks.approve(approval.id)
    const approved = await comparePulse(personClient(), { project: "PSN" })
    expect(approved.summary).toMatchObject({
      blockedQuestions: 1,
      awaitingApproval: 0,
      readyTasks: 1,
    })
    expect(approved.attentionCount).toBe(1)
  })

  it("treats elapsed claims as ready from the database clock without a worker sweep", async () => {
    const issue = await api.as(person).issues.create({
      project: "PSL",
      title: "Elapsed lease",
      state: "todo",
    })
    const task = (await api.as(person).tasks.create(issue.id, { text: "Slow work" })).task
    await agentClient().tasks.claim(task.id, { lease: 120 })

    const active = await comparePulse(personClient(), { project: "PSL" })
    expect(active.summary.activeLeases).toBe(1)
    expect(active.summary.readyTasks).toBe(0)

    // Time passes in the database while the task row still says `claimed`.
    await api.db.execute(sql`
      update bord.tasks
      set claim_until = clock_timestamp() - interval '1 minute'
      where id = ${task.id}
    `)
    const elapsed = await comparePulse(personClient(), { project: "PSL" })
    expect(elapsed.summary.activeLeases).toBe(0)
    expect(elapsed.summary.readyTasks).toBe(1)

    // An elapsed claim on a closed issue neither stays active nor becomes ready.
    const closed = await api.as(person).issues.create({
      project: "PSL",
      title: "Closed elapsed lease",
      state: "todo",
    })
    const closedTask = (await api.as(person).tasks.create(closed.id, { text: "Closed slow" })).task
    await agentClient().tasks.claim(closedTask.id, { lease: 120 })
    await api.db.execute(sql`
      update bord.tasks
      set claim_until = clock_timestamp() - interval '1 minute'
      where id = ${closedTask.id}
    `)
    await api.as(person).issues.update(closed.id, { state: "done" })
    const afterClosed = await comparePulse(personClient(), { project: "PSL" })
    expect(afterClosed.summary.activeLeases).toBe(0)
    expect(afterClosed.summary.readyTasks).toBe(1)
  })

  it("excludes archived projects and issues, and zeroes an empty workspace", async () => {
    const empty = await comparePulse(personClient(), { project: "PSE" })
    expect(empty.summary).toEqual({
      activeLeases: 0,
      blockedQuestions: 0,
      awaitingApproval: 0,
      readyReview: 0,
      failedTasks: 0,
      readyTasks: 0,
      waitingTasks: 0,
      completedTasks: 0,
      autonomyPercent: 100,
    })
    expect(empty.attentionCount).toBe(0)

    const psa = await api.as(admin).projects.get("PSA")
    const archivedIssue = await api.as(person).issues.create({
      project: "PSA",
      title: "Will be archived",
      state: "todo",
    })
    await api.as(person).tasks.create(archivedIssue.id, { text: "Archived ready" })
    const keptIssue = await api.as(person).issues.create({
      project: "PSA",
      title: "Stays live",
      state: "todo",
    })
    await api.as(person).tasks.create(keptIssue.id, { text: "Kept ready" })
    const keptClaimed = (await api.as(person).tasks.create(keptIssue.id, { text: "Kept claimed" })).task
    await agentClient().tasks.claim(keptClaimed.id, { lease: 120 })

    const beforeArchive = await comparePulse(personClient(), { project: "PSA" })
    expect(beforeArchive.summary.readyTasks).toBe(2)
    expect(beforeArchive.summary.activeLeases).toBe(1)

    await api.as(person).issues.archive(archivedIssue.id, { archived: true })
    const issueArchived = await comparePulse(personClient(), { project: "PSA" })
    expect(issueArchived.summary.readyTasks).toBe(1)
    expect(issueArchived.summary.activeLeases).toBe(1)

    await api.as(person).issues.archive(archivedIssue.id, { archived: false })
    const issueRestored = await comparePulse(personClient(), { project: "PSA" })
    expect(issueRestored.summary.readyTasks).toBe(2)

    const scopedArchiveBot = await api.agentKey(admin, "archive-scoped-bot", psa.id)
    await api.as(admin).projects.update("PSA", { archived: true })
    const projectArchived = await comparePulse(personClient(), { project: "PSA" })
    expect(projectArchived.summary.readyTasks).toBe(0)
    expect(projectArchived.summary.activeLeases).toBe(0)
    expect(projectArchived.summary.completedTasks).toBe(0)

    // A scoped agent whose only project is archived sees an empty workspace.
    const archivedScope = await comparePulse(api.asAgent(scopedArchiveBot))
    expect(archivedScope.summary).toEqual(empty.summary)
    expect(archivedScope.attentionCount).toBe(0)

    await api.as(admin).projects.update("PSA", { archived: false })
  })

  it("keeps agent project scope isolation and rejects projects outside it", async () => {
    const issueTwo = await api.as(person).issues.create({
      project: "PS2",
      title: "Scoped ready",
      state: "todo",
    })
    await api.as(person).tasks.create(issueTwo.id, { text: "Only in PS2" })

    const issueThree = await api.as(person).issues.create({
      project: "PS3",
      title: "Other project failure",
      state: "todo",
    })
    const failed = (await api.as(person).tasks.create(issueThree.id, { text: "Fails in PS3" })).task
    const claim = await api.as(person).tasks.claim(failed.id, {})
    await api.as(person).tasks.fail(failed.id, {
      epoch: claim.epoch,
      token: claim.token,
      reason: "Only in PS3",
    })

    const scopedKey = await api.agentKey(admin, "pulse-scoped-bot", issueTwo.projectId)
    const scopedClient = api.asAgent(scopedKey)
    const humanTwo = await comparePulse(personClient(), { project: "PS2" })
    const humanThree = await comparePulse(personClient(), { project: "PS3" })

    expect(humanTwo.summary.readyTasks).toBe(1)
    expect(humanTwo.summary.failedTasks).toBe(0)
    expect(humanThree.summary.readyTasks).toBe(0)
    expect(humanThree.summary.failedTasks).toBe(1)

    const scoped = await comparePulse(scopedClient)
    expect(scoped.summary).toEqual(humanTwo.summary)
    expect(scoped.attentionCount).toBe(humanTwo.attentionCount)
    expect(scoped.summary.failedTasks).toBe(0)

    await expect(scopedClient.pulse.summary({ project: "PS3" })).rejects.toMatchObject({ status: 404 })
    await expect(scopedClient.pulse.get({ project: "PS3" })).rejects.toMatchObject({ status: 404 })
  })
})
