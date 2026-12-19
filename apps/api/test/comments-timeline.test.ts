import type { BordEventData, Issue } from "@bord/contracts"
import { activity, eventLog, messages, type UserRow } from "@bord/db"
import { and, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let bob: UserRow
let claudeKey: string
let otherScoped: string

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  bob = await api.user("bob")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "CMT", name: "Comments" })
  const other = await api.as(ronin).projects.create({ key: "CMX", name: "Elsewhere" })
  otherScoped = await api.agentKey(ronin, "elsewhere", other.id)
})

afterAll(async () => {
  await api?.stop()
})

describe("comments", () => {
  let issue: Issue

  it("stores a native message as the caller, resolving @mentions of our people", async () => {
    issue = await api.as(alice).issues.create({ project: "CMT", title: "Discuss" })
    const comment = await api.as(alice).comments.create(issue.key, {
      body: "@bob can you look? cc @ronin, not `@alice`, not me@example.com, not @nobody or @ronin/claude",
    })
    expect(comment).toMatchObject({
      author: { kind: "user", username: "alice" },
      authorDisplay: "alice",
      editedAt: null,
    })
    expect(comment.body).toContain("@bob can you look? cc @ronin")

    const [stored] = await api.db.select().from(messages).where(eq(messages.id, comment.id))
    expect(stored).toMatchObject({
      projectId: issue.projectId,
      issueId: issue.id,
      taskId: null,
      authorDisplay: "alice",
      deleted: false,
    })
    expect(stored!.body).toContain("@bob can you look?")
    expect(stored!.author).toMatchObject({ kind: "user", username: "alice" })

    const [event] = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.issueId, issue.id), eq(eventLog.type, "comment.created")))
    expect(event).toMatchObject({ actorUserId: alice.id, messageId: comment.id, projectId: issue.projectId })
    expect(new Set((event!.data as BordEventData).mentions)).toEqual(new Set([bob.id, ronin.id]))

    const history = await api.db.select().from(activity).where(eq(activity.issueId, issue.id))
    expect(history.some((row) => row.entry.kind === "message" && row.entry.message.id === comment.id)).toBe(true)
  })

  it("agents comment as 'claude via ronin'", async () => {
    const comment = await api.asAgent(claudeKey).comments.create(issue.key, { body: "On it." })
    expect(comment.author).toMatchObject({ kind: "agent", agentName: "claude", ownerUsername: "ronin" })
    expect(comment.authorDisplay).toBe("claude via ronin")
  })

  it("lists comments oldest first, without our history edits, paged", async () => {
    await api.as(bob).issues.update(issue.key, { state: "todo" })
    for (let i = 0; i < 3; i++) await api.as(bob).comments.create(issue.key, { body: `note ${i}` })

    const all = await api.as(ronin).comments.list(issue.key)
    expect(all.items.map((c) => c.body.slice(0, 7))).toEqual(["@bob ca", "On it.", "note 0", "note 1", "note 2"])
    expect(all.items[1]!.author).toMatchObject({ kind: "agent", agentName: "claude" })
    expect(all.nextCursor).toBeNull()

    const p1 = await api.as(ronin).comments.list(issue.key, { limit: 2 })
    expect(p1.items).toHaveLength(2)
    const p2 = await api.as(ronin).comments.list(issue.key, { limit: 2, cursor: p1.nextCursor! })
    const p3 = await api.as(ronin).comments.list(issue.key, { limit: 2, cursor: p2.nextCursor! })
    expect([...p1.items, ...p2.items, ...p3.items].map((c) => c.id)).toEqual(all.items.map((c) => c.id))
    expect(p3.nextCursor).toBeNull()
    await expect(api.as(ronin).comments.list(issue.key, { cursor: "garbage" })).rejects.toMatchObject({ status: 400 })
  })

  it("validates the body and keeps scoped agents out of other projects", async () => {
    await expect(api.as(alice).comments.create(issue.key, { body: "   " })).rejects.toMatchObject({ status: 400 })
    await expect(api.asAgent(otherScoped).comments.create(issue.key, { body: "hi" })).rejects.toMatchObject({ status: 404 })
    await expect(api.asAgent(otherScoped).comments.list(issue.key)).rejects.toMatchObject({ status: 404 })
    await expect(api.anonymous().comments.list(issue.key)).rejects.toMatchObject({ status: 401 })
  })
})

describe("timeline", () => {
  it("merges comments, edits with diffs and native task events, in order", async () => {
    const issue = await api.as(alice).issues.create({ project: "CMT", title: "Timeline" })
    await api.as(alice).comments.create(issue.key, { body: "first" })
    await api.as(bob).issues.update(issue.key, { state: "in_progress", assigneeUserId: alice.id })

    const agent = api.asAgent(claudeKey)
    const { task } = await agent.tasks.create(issue.key, { text: "Write the fix\n\nDetails here" })
    const claim = await agent.tasks.claim(task.id)
    await agent.tasks.complete(task.id, { epoch: claim.epoch, token: claim.token, result: "commit abc123" })
    await api.as(alice).comments.create(issue.key, { body: "thanks @claude" })
    // Another issue's task never shows up here.
    const other = await api.as(alice).issues.create({ project: "CMT", title: "Other" })
    const unrelated = await agent.tasks.create(other.key, { text: "unrelated" })
    expect((await api.as(ronin).timeline.get(other.key)).items.map((e) => e.kind)).toEqual(["issue_created", "task_event"])

    const timeline = await api.as(ronin).timeline.get(issue.key)
    const summary = timeline.items.map((e) =>
      e.kind === "task_event" ? `task:${e.state}` : e.kind === "comment" ? `comment:${e.comment.body}` : e.kind
    )
    expect(summary).toEqual([
      "issue_created",
      "comment:first",
      "issue_updated",
      "task:ready",
      "task:claimed",
      "task:completed",
      "issue_updated", // derived: all its tasks are completed
      "comment:thanks @claude",
    ])
    const [created, , updated, taskCreated, , completed, derived] = timeline.items
    expect(created).toMatchObject({ id: issue.boardThreadId, actor: { kind: "user", username: "alice" } })
    expect(updated).toMatchObject({
      kind: "issue_updated",
      actor: { kind: "user", username: "bob" },
      changes: [
        { field: "state", from: "backlog", to: "in_progress" },
        { field: "assigneeUserId", from: null, to: alice.id },
      ],
    })
    expect(taskCreated).toMatchObject({ kind: "task_event", taskId: task.id, text: 'created task "Write the fix"' })
    expect(completed).toMatchObject({
      taskId: task.id,
      actor: { kind: "agent", displayName: "claude via ronin" },
      text: 'completed task "Write the fix": commit abc123',
    })
    expect(derived).toMatchObject({
      kind: "issue_updated",
      actor: { kind: "system", name: "bord" },
      changes: [{ field: "state", from: "in_progress", to: "in_review" }],
      note: "all its tasks are completed",
    })
    expect(new Set(timeline.items.map((e) => e.id)).size).toBe(timeline.items.length)

    const p1 = await api.as(ronin).timeline.get(issue.key, { limit: 4 })
    const p2 = await api.as(ronin).timeline.get(issue.key, { limit: 4, cursor: p1.nextCursor! })
    expect([...p1.items, ...p2.items]).toEqual(timeline.items)
    expect(p2.nextCursor).toBeNull()
    // The unrelated task belongs to the other issue only.
    expect((await api.as(ronin).timeline.get(issue.key)).items.some((e) => e.kind === "task_event" && e.taskId === unrelated.task.id)).toBe(false)
  })

  it("shows archive and restore as issue_updated on archivedAt", async () => {
    const issue = await api.as(alice).issues.create({ project: "CMT", title: "Archive me" })
    await api.as(alice).issues.archive(issue.key)
    await api.as(alice).issues.archive(issue.key, { archived: false })
    const items = (await api.as(alice).timeline.get(issue.key)).items
    expect(items.map((e) => (e.kind === "issue_updated" ? e.changes.map((c) => c.field).join() : e.kind))).toEqual([
      "issue_created",
      "archivedAt",
      "archivedAt",
    ])
  })

  it("keeps scoped agents out of other projects", async () => {
    const issue = await api.as(alice).issues.create({ project: "CMT", title: "Private" })
    await expect(api.asAgent(otherScoped).timeline.get(issue.key)).rejects.toMatchObject({ status: 404 })
    expect((await api.asAgent(claudeKey).timeline.get(issue.key)).items).toHaveLength(1)
  })
})
