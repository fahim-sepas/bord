import { boardActorId, type ActivityEntry, DEFAULT_LEASE_SECONDS } from "@bord/contracts"
import { activity, eventLog, issues, messages, projects, taskDependencies, tasks } from "@bord/db"
import { and, asc, desc, eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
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

async function taskRow(id: string) {
  const [row] = await api.db.select().from(tasks).where(eq(tasks.id, id))
  return row
}

async function history(issueId: string): Promise<ActivityEntry[]> {
  const rows = await api.db.select().from(activity).where(eq(activity.issueId, issueId)).orderBy(asc(activity.position))
  return rows.map((r) => r.entry)
}

describe("task lifecycle", () => {
  it("creates a native task, lists and gets it", async () => {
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
    const row = await taskRow(task.id)
    expect(row).toMatchObject({
      issueId: issue.id,
      text: "Reproduce it",
      state: "ready",
      labels: ["step=repro"],
      assignedTo: null,
      epoch: 0,
      claimActor: null,
      claimUntil: null,
      tokenHash: null,
    })
    expect(row!.createdBy).toMatchObject({ kind: "user", username: "alice" })
    expect(await person().tasks.get(task.id)).toEqual(task)
    const list = await person().tasks.list(issue.key)
    expect(list.items.map((t) => t.id)).toEqual([task.id])
    // Tasks of another issue aren't listed.
    const other = await person().issues.create({ project: "TSK", title: "Other" })
    expect((await person().tasks.list(other.key)).items).toEqual([])
  })

  it("claim → renew → complete (result required) → issue in_progress then in_review", async () => {
    const issue = await person().issues.create({
      project: "TSK",
      title: "Ship it",
      state: "todo",
      assigneeUserId: alice.id,
    })
    const { task } = await person().tasks.create(issue.id, { text: "Write the patch" })

    const claimed = await agent().tasks.claim(task.id, { lease: 120 })
    expect(claimed.task.state).toBe("claimed")
    expect(claimed.task.claim?.claimedBy).toMatchObject({ kind: "agent", displayName: "claude via ronin" })
    expect(claimed.token).toBeTruthy()
    const claimedRow = await taskRow(task.id)
    expect(claimedRow).toMatchObject({ state: "claimed", epoch: 1 })
    expect(claimedRow!.claimActor).toMatchObject({
      kind: "agent",
      agentName: "claude",
      displayName: "claude via ronin",
    })
    expect(claimedRow!.claimUntil?.toISOString()).toBe(claimed.until)
    expect(claimedRow!.tokenHash).toBeTruthy()
    expect(claimedRow!.tokenHash).not.toBe(claimed.token)
    expect(claimedRow!.tokenHash).not.toContain(claimed.token)
    expect((await issueRow(issue.id)).state).toBe("in_progress")

    const renewed = await agent().tasks.renew(task.id, { epoch: claimed.epoch, token: claimed.token, lease: 300 })
    expect(Date.parse(renewed.until)).toBeGreaterThan(Date.parse(claimed.until))
    const renewedRow = await taskRow(task.id)
    expect(renewedRow).toMatchObject({ state: "claimed", epoch: 1 })
    expect(renewedRow!.claimUntil?.toISOString()).toBe(renewed.until)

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
    const doneRow = await taskRow(task.id)
    expect(doneRow).toMatchObject({ state: "completed", result: "fixed in a1b2c3, tests pass", epoch: 1 })
    expect(doneRow!.claimActor).toBeNull()
    expect(doneRow!.claimUntil).toBeNull()
    expect(doneRow!.tokenHash).toBeNull()

    const row = await issueRow(issue.id)
    expect(row.state).toBe("in_review")

    // Derived writes are system events with their diff, and native history entries.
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
    // System edits are history, not comments.
    expect((await person().comments.list(issue.key)).items).toEqual([])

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

  it("competing claims: exactly one lands; release makes it claimable again with a new epoch", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Race" })
    const { task } = await person().tasks.create(issue.id, { text: "contested" })
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => (i % 2 === 0 ? agent().tasks.claim(task.id) : person().tasks.claim(task.id)))
    )
    const won = results.filter((r) => r.status === "fulfilled")
    const lost = results.filter((r) => r.status === "rejected")
    expect(won).toHaveLength(1)
    expect(lost).toHaveLength(5)
    for (const r of lost) expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409, code: "conflict" })

    const winner = (won[0] as PromiseFulfilledResult<Awaited<ReturnType<ReturnType<typeof agent>["tasks"]["claim"]>>>)
      .value
    const claimedRow = await taskRow(task.id)
    expect(claimedRow).toMatchObject({ state: "claimed", epoch: 1 })
    expect(claimedRow!.tokenHash).toBeTruthy()
    expect(claimedRow!.tokenHash).not.toContain(winner.token)

    const holder = winner.task.claim!.claimedBy!.kind === "agent" ? agent() : person()
    const released = await holder.tasks.release(task.id, { epoch: winner.epoch, token: winner.token })
    expect(released.state).toBe("ready")
    const releasedRow = await taskRow(task.id)
    expect(releasedRow).toMatchObject({ state: "ready", epoch: 1 })
    expect(releasedRow!.claimActor).toBeNull()
    expect(releasedRow!.tokenHash).toBeNull()
    const again = await person().tasks.claim(task.id)
    expect(again.epoch).toBe(winner.epoch + 1)
    expect(again.token).not.toBe(winner.token)
  })

  it("rejects stale claim proofs and lets another actor reclaim an expired lease without the worker", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Leases" })
    const { task } = await person().tasks.create(issue.id, { text: "lease me" })

    // Omitting the lease uses the contract's observed default.
    const first = await agent().tasks.claim(task.id)
    const seconds = (Date.parse(first.until) - Date.now()) / 1000
    expect(seconds).toBeGreaterThan(DEFAULT_LEASE_SECONDS - 10)
    expect(seconds).toBeLessThanOrEqual(DEFAULT_LEASE_SECONDS)

    await agent().tasks.release(task.id, { epoch: first.epoch, token: first.token })
    const second = await person().tasks.claim(task.id)
    expect(second.epoch).toBe(first.epoch + 1)
    expect(second.token).not.toBe(first.token)

    // Old epoch/token after release and reclaim is stale for every claim-bound write.
    await expect(agent().tasks.renew(task.id, { epoch: first.epoch, token: first.token })).rejects.toMatchObject({
      status: 409,
    })
    await expect(agent().tasks.release(task.id, { epoch: first.epoch, token: first.token })).rejects.toMatchObject({
      status: 409,
    })
    await expect(
      agent().tasks.complete(task.id, { epoch: first.epoch, token: first.token, result: "old" })
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      agent().tasks.fail(task.id, { epoch: first.epoch, token: first.token, reason: "old" })
    ).rejects.toMatchObject({
      status: 409,
    })
    await expect(
      agent().tasks.block(task.id, { epoch: first.epoch, token: first.token, question: "old?" })
    ).rejects.toMatchObject({
      status: 409,
    })
    expect(await taskRow(task.id)).toMatchObject({ state: "claimed", epoch: second.epoch })
    expect((await person().tasks.get(task.id)).claim?.claimedBy).toMatchObject({ kind: "user", username: "alice" })

    await person().tasks.release(task.id, { epoch: second.epoch, token: second.token })

    // An expired claim is reclaimable even though no worker sweep ran.
    const expiring = await agent().tasks.claim(task.id, { lease: 60 })
    await api.db
      .update(tasks)
      .set({ claimUntil: new Date(Date.now() - 60_000) })
      .where(eq(tasks.id, task.id))
    await expect(agent().tasks.renew(task.id, { epoch: expiring.epoch, token: expiring.token })).rejects.toMatchObject({
      status: 409,
    })
    await expect(
      agent().tasks.complete(task.id, { epoch: expiring.epoch, token: expiring.token, result: "late" })
    ).rejects.toMatchObject({ status: 409 })
    expect(await person().tasks.get(task.id)).toMatchObject({ state: "ready", claim: null })

    const reclaimed = await person().tasks.claim(task.id)
    expect(reclaimed.epoch).toBe(expiring.epoch + 1)
    expect(reclaimed.token).not.toBe(expiring.token)
    await expect(
      agent().tasks.release(task.id, { epoch: expiring.epoch, token: expiring.token })
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      agent().tasks.complete(task.id, { epoch: expiring.epoch, token: expiring.token, result: "late" })
    ).rejects.toMatchObject({ status: 409 })
    const finished = await person().tasks.complete(task.id, {
      epoch: reclaimed.epoch,
      token: reclaimed.token,
      result: "finished",
    })
    expect(finished).toMatchObject({ state: "completed", result: "finished" })
  })

  it("supports native dependencies between tasks of the same issue", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Pipeline" })
    const first = (await person().tasks.create(issue.id, { text: "build" })).task
    const second = (await person().tasks.create(issue.id, { text: "deploy", needs: [first.id] })).task
    expect(second).toMatchObject({ state: "waiting", needs: [first.id] })
    expect(await api.db.select().from(taskDependencies).where(eq(taskDependencies.taskId, second.id))).toEqual([
      expect.objectContaining({ taskId: second.id, needsId: first.id, position: 0 }),
    ])
    await expect(person().tasks.claim(second.id)).rejects.toMatchObject({ status: 409 })

    const other = await person().issues.create({ project: "TSK", title: "Unrelated" })
    await expect(person().tasks.create(other.id, { text: "x", needs: [first.id] })).rejects.toMatchObject({
      status: 400,
    })

    const c = await person().tasks.claim(first.id)
    await person().tasks.complete(first.id, { epoch: c.epoch, token: c.token, result: "built" })
    expect((await person().tasks.get(second.id)).state).toBe("ready")
    expect((await person().tasks.list(issue.id, { state: ["completed"] })).items.map((t) => t.id)).toEqual([first.id])

    // The native system readied the dependent task itself.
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
    const failed = await agent().tasks.fail(task.id, {
      epoch: claim!.epoch,
      token: claim!.token,
      reason: "can't reproduce",
    })
    expect(failed).toMatchObject({ state: "failed", reason: "can't reproduce", claim: null })
    expect(await taskRow(task.id)).toMatchObject({
      state: "failed",
      reason: "can't reproduce",
      claimActor: null,
      claimUntil: null,
      tokenHash: null,
    })
  })

  it("block with a question sets needs input; answering stores a task reply, unblocks and clears it", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Ask a human", assigneeUserId: alice.id })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "migrate db", claim: true })
    const blocked = await agent().tasks.block(task.id, {
      question: "Drop the legacy column?",
      epoch: claim!.epoch,
      token: claim!.token,
    })
    expect(blocked).toMatchObject({
      state: "blocked",
      blocked: { kind: "question", reason: "Drop the legacy column?" },
    })
    expect((await issueRow(issue.id)).needsInput).toBe(true)
    expect(await taskRow(task.id)).toMatchObject({
      state: "blocked",
      blockedKind: "question",
      blockedReason: "Drop the legacy column?",
      claimActor: null,
      tokenHash: null,
    })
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
    const replies = await api.db.select().from(messages).where(eq(messages.taskId, task.id)).orderBy(asc(messages.id))
    expect(replies.map((m) => m.body)).toContain("Yes, drop it.")
    expect(replies.find((m) => m.body === "Yes, drop it.")).toMatchObject({
      projectId: issue.projectId,
      issueId: issue.id,
      authorDisplay: "alice",
    })
    expect(replies.find((m) => m.body === "Yes, drop it.")?.author).toMatchObject({ kind: "user", username: "alice" })
  })

  it("agents can't cancel tasks; people can", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Cancel me" })
    const { task } = await agent().tasks.create(issue.id, { text: "maybe" })
    await expect(agent().tasks.cancel(task.id, { reason: "nah" })).rejects.toMatchObject({ status: 403 })
    expect(await person().tasks.cancel(task.id, { reason: "superseded" })).toMatchObject({
      state: "canceled",
      reason: "superseded",
    })
    expect(await taskRow(task.id)).toMatchObject({ state: "canceled", reason: "superseded" })
  })

  it("people reopen a failed task in place, preserving id, labels and assignee, and releasing dependents", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Reopen in place", state: "todo" })
    const assignee = boardActorId(alice.id)
    const { task } = await person().tasks.create(issue.id, {
      text: "first attempt",
      labels: ["step=retry"],
      assignedTo: assignee,
    })
    const { task: dependent } = await person().tasks.create(issue.id, { text: "after it", needs: [task.id] })
    expect(dependent.state).toBe("waiting")

    const first = await person().tasks.claim(task.id, { lease: 120 })
    await person().tasks.fail(task.id, { epoch: first.epoch, token: first.token, reason: "flaky" })
    expect((await person().tasks.get(dependent.id)).state).toBe("waiting")

    await expect(agent().tasks.reopen(task.id)).rejects.toMatchObject({ status: 403 })
    const reopened = await person().tasks.reopen(task.id)
    expect(reopened).toMatchObject({
      id: task.id,
      state: "ready",
      labels: ["step=retry"],
      assignedTo: assignee,
      reason: null,
      claim: null,
    })
    expect(await taskRow(task.id)).toMatchObject({
      id: task.id,
      state: "ready",
      labels: ["step=retry"],
      assignedTo: assignee,
      reason: null,
      claimActor: null,
      claimUntil: null,
      tokenHash: null,
    })
    const reopenedEntry = (await history(issue.id)).find(
      (entry) => entry.kind === "task_event" && entry.task.id === task.id && entry.event === "task.reopened"
    )
    expect(reopenedEntry).toMatchObject({
      kind: "task_event",
      actor: { kind: "user", username: "alice" },
      task: { id: task.id, title: "first attempt" },
      state: "ready",
    })
    const timeline = await person().timeline.get(issue.key)
    const timelineEntry = timeline.items.find(
      (entry) => entry.kind === "task_event" && entry.taskId === task.id && entry.text.includes("reopened task")
    )
    expect(timelineEntry).toMatchObject({ actor: { kind: "user", username: "alice" }, state: "ready" })

    // The same task is claimable again; completing it releases its dependent.
    const second = await person().tasks.claim(task.id)
    expect(second.epoch).toBeGreaterThan(first.epoch)
    await person().tasks.complete(task.id, { epoch: second.epoch, token: second.token, result: "retry worked" })
    expect((await person().tasks.get(dependent.id)).state).toBe("ready")
  })

  it("writes task state, derived issue state and history atomically", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Transactional history", state: "todo" })
    const { task } = await person().tasks.create(issue.id, { text: "Ship", labels: ["area=core"] })
    const claim = await agent().tasks.claim(task.id, { lease: 120 })

    const beforeTask = await taskRow(task.id)
    const beforeIssue = await issueRow(issue.id)
    const beforeHistory = (await api.db.select().from(activity).where(eq(activity.issueId, issue.id))).length
    const beforeEvents = (await api.db.select().from(eventLog).where(eq(eventLog.issueId, issue.id))).length

    await expect(
      agent().tasks.complete(task.id, { epoch: claim.epoch, token: "wrong", result: "done" })
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      agent().tasks.complete(task.id, { epoch: claim.epoch, token: claim.token, result: "   " })
    ).rejects.toMatchObject({ status: 400 })
    expect(await taskRow(task.id)).toEqual(beforeTask)
    expect(await issueRow(issue.id)).toEqual(beforeIssue)
    expect((await api.db.select().from(activity).where(eq(activity.issueId, issue.id))).length).toBe(beforeHistory)
    expect((await api.db.select().from(eventLog).where(eq(eventLog.issueId, issue.id))).length).toBe(beforeEvents)

    await agent().tasks.complete(task.id, { epoch: claim.epoch, token: claim.token, result: "verified" })
    expect(await taskRow(task.id)).toMatchObject({ id: task.id, state: "completed", result: "verified" })
    expect((await issueRow(issue.id)).state).toBe("in_review")

    const entries = await history(issue.id)
    expect(
      entries.map((entry) =>
        entry.kind === "task_event"
          ? `task:${entry.event}`
          : entry.kind === "issue_updated"
            ? `issue_updated:${entry.changes.map((c) => c.field).join(",")}`
            : entry.kind
      )
    ).toEqual([
      "issue_created",
      "task:task.created",
      "task:task.claimed",
      "issue_updated:state",
      "task:task.completed",
      "issue_updated:state",
    ])
    const completed = entries.find((entry) => entry.kind === "task_event" && entry.event === "task.completed")
    expect(completed).toMatchObject({
      kind: "task_event",
      project: { id: issue.projectId, key: "TSK" },
      issue: { id: issue.id, key: issue.key, title: "Transactional history" },
      task: { id: task.id, title: "Ship" },
      state: "completed",
      detail: "verified",
      actor: { kind: "agent", displayName: "claude via ronin" },
    })
    const completedRow = (
      await api.db.select().from(activity).where(eq(activity.issueId, issue.id)).orderBy(asc(activity.position))
    ).find((row) => row.entry.kind === "task_event" && row.entry.event === "task.completed")
    expect(completedRow).toMatchObject({
      projectId: issue.projectId,
      issueId: issue.id,
      taskId: task.id,
    })
  })

  it("refuses reserved labels, unknown tasks and other projects' tasks for scoped keys", async () => {
    const issue = await person().issues.create({ project: "TSK", title: "Labels" })
    await expect(person().tasks.create(issue.id, { text: "x", labels: ["bord.issue=evil"] })).rejects.toMatchObject({
      status: 400,
    })
    await expect(person().tasks.create(issue.id, { text: "x", labels: ["board.kind=task"] })).rejects.toMatchObject({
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
    expect(await taskRow(task.id)).toMatchObject({ state: "blocked", blockedKind: "approval", claimActor: null })

    await expect(agent().tasks.claim(task.id)).rejects.toMatchObject({ status: 409 })
    await expect(agent().tasks.unblock(task.id)).rejects.toMatchObject({ status: 403 })
    await expect(agent().tasks.approve(task.id)).rejects.toMatchObject({ status: 403 })

    const approved = await person().tasks.approve(task.id)
    expect(approved).toMatchObject({ state: "ready", awaitingApproval: false, blocked: null })
    expect(await taskRow(task.id)).toMatchObject({ state: "ready", blockedKind: null, blockedReason: null })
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
