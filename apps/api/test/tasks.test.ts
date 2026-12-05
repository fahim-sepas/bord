import { eventLog, issues, projects } from "@bord/db"
import type { ThreadView } from "@vercel/board"
import { and, desc, eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { effectiveState, toTask } from "../src/services/tasks.ts"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: Awaited<ReturnType<TestApi["user"]>>
let alice: Awaited<ReturnType<TestApi["user"]>>
let claudeKey: string

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "TSK", name: "Tasks" })
  await api.as(ronin).projects.create({ key: "GATE", name: "Gated", requireAgentTaskApproval: true })
})

afterAll(async () => {
  // The test database is shared by every file: leave no issues (or their inbox items) behind.
  await api?.db.delete(projects).where(inArray(projects.key, ["TSK", "GATE"]))
  await api?.stop()
})

const person = () => api.as(alice)
const agent = () => api.asAgent(claudeKey)

async function issueRow(id: string) {
  const [row] = await api.db.select().from(issues).where(eq(issues.id, id))
  return row!
}

async function thread(id: string): Promise<ThreadView> {
  const res = await api.request(`/api/board/messages/${id}?limit=50`, { headers: { "x-bord-user": ronin.id } })
  return (await res.json()) as ThreadView
}

describe("task lifecycle", () => {
  it("creates a task in the issue's thread channel, lists and gets it", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Fix the login bug", state: "todo" })
    const { task, claim } = await person().tasks.create(issue.key, { text: "Reproduce it", labels: ["step=repro"] })
    expect(claim).toBeNull()
    expect(task).toMatchObject({
      issueId: issue.id,
      text: "Reproduce it",
      state: "ready",
      labels: ["step=repro"],
      createdBy: { kind: "user", username: "alice" },
      claim: null,
      awaitingApproval: false,
    })
    expect(await person().tasks.get(task.id)).toEqual(task)
    const list = await person().tasks.list(issue.key)
    expect(list.items.map((t) => t.id)).toEqual([task.id])
    // Tasks of another issue aren't listed.
    const other = await person().issues.create({ project: "TSK", title: "Other" })
    expect((await person().tasks.list(other.key)).items).toEqual([])
  })

  it("claim → renew → complete (result required) → issue in_progress then in_review", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Ship it", state: "todo", assigneeUserId: alice.id })
    const { task } = await person().tasks.create(issue.id, { text: "Write the patch" })

    const claimed = await agent().tasks.claim(task.id, { lease: 120 })
    expect(claimed.task.state).toBe("claimed")
    expect(claimed.task.claim?.claimedBy).toMatchObject({ kind: "agent", displayName: "claude via ronin" })
    expect(claimed.token).toBeTruthy()
    expect((await issueRow(issue.id)).state).toBe("in_progress")

    const renewed = await agent().tasks.renew(task.id, { epoch: claimed.epoch, token: claimed.token, lease: 300 })
    expect(Date.parse(renewed.until)).toBeGreaterThan(Date.parse(claimed.until))

    await expect(
      agent().tasks.complete(task.id, { epoch: claimed.epoch, token: claimed.token, result: " " })
    ).rejects.toMatchObject({ status: 400 })
    // Someone without the claim can't settle it.
    await expect(
      person().tasks.complete(task.id, { epoch: claimed.epoch, token: "nope", result: "done" })
    ).rejects.toMatchObject({ status: 409 })

    const done = await agent().tasks.complete(task.id, {
      epoch: claimed.epoch,
      token: claimed.token,
      result: "fixed in a1b2c3, tests pass",
    })
    expect(done).toMatchObject({ state: "completed", result: "fixed in a1b2c3, tests pass", claim: null })

    const row = await issueRow(issue.id)
    expect(row.state).toBe("in_review")

    // Derived writes are system events with their diff, and notes in the thread.
    const derived = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.issueId, issue.id), eq(eventLog.type, "issue.updated")))
      .orderBy(eventLog.id)
    expect(derived.map((e) => e.data)).toEqual([
      expect.objectContaining({ cause: "derived", changes: { state: { from: "todo", to: "in_progress" } } }),
      expect.objectContaining({ cause: "derived", changes: { state: { from: "in_progress", to: "in_review" } } }),
    ])
    expect(derived.every((e) => e.actorUserId === null)).toBe(true)
    const notes = (await thread(issue.boardThreadId!)).replies.filter((m) => m.labels["bord.event"] === "issue.updated")
    expect(notes.map((m) => m.text)).toEqual([
      expect.stringContaining("state: todo → in_progress"),
      expect.stringContaining("state: in_progress → in_review"),
    ])

    // Regression: derived edits used to render as an "unknown" actor with no
    // changes, because their thread message wasn't joined to its event.
    const timeline = await api.as(ronin).timeline.get(issue.key)
    const derivedEntries = timeline.items.filter((entry) => entry.kind === "issue_updated")
    expect(derivedEntries).toMatchObject([
      {
        actor: { kind: "system", name: "bord", displayName: "bord" },
        changes: [{ field: "state", from: "todo", to: "in_progress" }],
        note: "a task was claimed",
      },
      {
        actor: { kind: "system", name: "bord", displayName: "bord" },
        changes: [{ field: "state", from: "in_progress", to: "in_review" }],
        note: "all its tasks are completed",
      },
    ])

    const changed = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.issueId, issue.id), eq(eventLog.type, "task.changed")))
      .orderBy(eventLog.id)
    expect(changed.map((e) => (e.data as { boardEvent: string }).boardEvent)).toEqual([
      "task.created",
      "task.claimed",
      "task.completed",
    ])
  })

  it("only moves to in_review when every (non-canceled) task is completed", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Two steps", state: "backlog" })
    const a = (await person().tasks.create(issue.id, { text: "step a" })).task
    const b = (await person().tasks.create(issue.id, { text: "step b" })).task
    const c = (await person().tasks.create(issue.id, { text: "step c" })).task
    const ca = await person().tasks.claim(a.id)
    expect((await issueRow(issue.id)).state).toBe("in_progress")
    await person().tasks.complete(a.id, { epoch: ca.epoch, token: ca.token, result: "a done" })
    expect((await issueRow(issue.id)).state).toBe("in_progress")
    await person().tasks.cancel(c.id, { reason: "not needed" })
    const cb = await person().tasks.claim(b.id)
    await person().tasks.complete(b.id, { epoch: cb.epoch, token: cb.token, result: "b done" })
    expect((await issueRow(issue.id)).state).toBe("in_review")
  })

  it("doesn't move an issue a person already moved past todo", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Already reviewed", state: "in_review" })
    const { task } = await person().tasks.create(issue.id, { text: "one more check", claim: true })
    expect(task.state).toBe("claimed")
    expect((await issueRow(issue.id)).state).toBe("in_review")
  })

  it("of two claimers racing, one lands; release makes it claimable again", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Race" })
    const { task } = await person().tasks.create(issue.id, { text: "contested" })
    const results = await Promise.allSettled([agent().tasks.claim(task.id), person().tasks.claim(task.id)])
    const won = results.filter((r) => r.status === "fulfilled")
    const lost = results.filter((r) => r.status === "rejected")
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(1)
    expect((lost[0] as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: "conflict" })

    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<ReturnType<typeof agent>["tasks"]["claim"]>>>).value
    const holder = winner.task.claim!.claimedBy!.kind === "agent" ? agent() : person()
    const released = await holder.tasks.release(task.id, { epoch: winner.epoch, token: winner.token })
    expect(released.state).toBe("ready")
    const again = await person().tasks.claim(task.id)
    expect(again.epoch).toBe(winner.epoch + 1)
  })

  it("supports needs between tasks of the same issue", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Pipeline" })
    const first = (await person().tasks.create(issue.id, { text: "build" })).task
    const second = (await person().tasks.create(issue.id, { text: "deploy", needs: [first.id] })).task
    expect(second).toMatchObject({ state: "waiting", needs: [first.id] })
    await expect(person().tasks.claim(second.id)).rejects.toMatchObject({ status: 409 })

    const other = await person().issues.create({ project: "TSK", title: "Unrelated" })
    await expect(person().tasks.create(other.id, { text: "x", needs: [first.id] })).rejects.toMatchObject({
      status: 400,
    })

    const c = await person().tasks.claim(first.id)
    await person().tasks.complete(first.id, { epoch: c.epoch, token: c.token, result: "built" })
    expect((await person().tasks.get(second.id)).state).toBe("ready")
    expect((await person().tasks.list(issue.id, { state: ["completed"] })).items.map((t) => t.id)).toEqual([first.id])

    // Board readied the dependent task itself: the timeline shows "bord",
    // not an unknown actor.
    const ready = (await person().timeline.get(issue.key)).items.find(
      (entry) => entry.kind === "task_event" && entry.taskId === second.id && entry.state === "ready"
    )
    expect(ready).toMatchObject({
      actor: { kind: "system", displayName: "bord" },
      text: 'task is ready "deploy"',
    })
  })

  it("fail records why", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Hard one" })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "try it", claim: true, lease: 60 })
    expect(claim).not.toBeNull()
    const failed = await agent().tasks.fail(task.id, { epoch: claim!.epoch, token: claim!.token, reason: "can't reproduce" })
    expect(failed).toMatchObject({ state: "failed", reason: "can't reproduce" })
  })

  it("block with a question sets needs input; answering unblocks and clears it", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Ask a human", assigneeUserId: alice.id })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "migrate db", claim: true })
    const blocked = await agent().tasks.block(task.id, {
      question: "Drop the legacy column?",
      epoch: claim!.epoch,
      token: claim!.token,
    })
    expect(blocked).toMatchObject({ state: "blocked", blocked: { kind: "question", reason: "Drop the legacy column?" } })
    expect((await issueRow(issue.id)).needsInput).toBe(true)
    const [event] = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.issueId, issue.id), eq(eventLog.type, "issue.updated")))
      .orderBy(desc(eventLog.id))
      .limit(1)
    expect(event!.data).toMatchObject({
      cause: "derived",
      changes: { needsInput: { from: false, to: true } },
      note: expect.stringContaining("Drop the legacy column?"),
      taskId: task.id,
    })

    const unblocked = await person().tasks.unblock(task.id, { answer: "Yes, drop it." })
    expect(unblocked.state).toBe("ready")
    expect((await issueRow(issue.id)).needsInput).toBe(false)
    const replies = (await thread(task.id)).replies
    expect(replies.map((m) => m.text)).toContain("Yes, drop it.")
  })

  it("agents can't cancel tasks; people can", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Cancel me" })
    const { task } = await agent().tasks.create(issue.id, { text: "maybe" })
    await expect(agent().tasks.cancel(task.id, { reason: "nah" })).rejects.toMatchObject({ status: 403 })
    expect(await person().tasks.cancel(task.id, { reason: "superseded" })).toMatchObject({
      state: "canceled",
      reason: "superseded",
    })
  })

  it("refuses reserved labels, unknown tasks and other projects' tasks for scoped keys", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Labels" })
    await expect(person().tasks.create(issue.id, { text: "x", labels: ["bord.issue=evil"] })).rejects.toMatchObject({
      status: 400,
    })
    await expect(person().tasks.get("999999999")).rejects.toMatchObject({ status: 404 })
    await expect(person().tasks.get(issue.boardThreadId!)).rejects.toMatchObject({ status: 404 })

    const gate = await api.as(ronin).projects.get("GATE")
    const scoped = api.asAgent(await api.agentKey(ronin, "gatebot", gate.id))
    const { task } = await person().tasks.create(issue.id, { text: "not yours" })
    await expect(scoped.tasks.get(task.id)).rejects.toMatchObject({ status: 404 })
    await expect(scoped.tasks.list(issue.id)).rejects.toMatchObject({ status: 404 })
    await expect(scoped.tasks.claim(task.id)).rejects.toMatchObject({ status: 404 })
  })
})

describe("approval gate", () => {
  it("holds an agent's task until a person approves it", async () => {
    const issue = await person().issues.create({ project: "GATE", title: "Gated work", state: "todo" })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "rm -rf build/", claim: true })
    expect(claim).toBeNull()
    expect(task).toMatchObject({ state: "blocked", awaitingApproval: true, blocked: { kind: "approval" } })
    // An approval hold isn't a question: no needs-input.
    expect((await issueRow(issue.id)).needsInput).toBe(false)

    await expect(agent().tasks.claim(task.id)).rejects.toMatchObject({ status: 409 })
    await expect(agent().tasks.unblock(task.id)).rejects.toMatchObject({ status: 403 })
    await expect(agent().tasks.approve(task.id)).rejects.toMatchObject({ status: 403 })

    const approved = await person().tasks.approve(task.id)
    expect(approved).toMatchObject({ state: "ready", awaitingApproval: false, blocked: null })
    await expect(person().tasks.approve(task.id)).rejects.toMatchObject({ status: 409 })

    const claimed = await agent().tasks.claim(task.id)
    expect(claimed.task.state).toBe("claimed")
    expect((await issueRow(issue.id)).state).toBe("in_progress")
  })

  it("doesn't hold tasks people create", async () => {
    const issue = await person().issues.create({ project: "GATE", title: "Person's task" })
    const { task } = await person().tasks.create(issue.id, { text: "by hand" })
    expect(task).toMatchObject({ state: "ready", awaitingApproval: false })
  })
})

describe("task view", () => {
  it("shows a claim whose lease ran out as ready", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Lapsed" })
    const { task } = await person().tasks.create(issue.id, { text: "slow", claim: true, lease: 60 })
    const message = (await thread(task.id)).message
    const later = Date.now() + 3_600_000
    expect(effectiveState(message)).toBe("claimed")
    expect(effectiveState(message, later)).toBe("ready")
    expect(toTask(message, new Map(), later)).toMatchObject({ state: "ready", claim: null })
  })
})
