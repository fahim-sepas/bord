import { type ActivityEntry, boardActorId, type Issue } from "@bord/contracts"
import { activity, messages, type UserRow } from "@bord/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let claudeKey: string
let elsewhereKey: string
let issue: Issue
let taskId: string
let act: { id: string; key: string }

function userActor(user: UserRow) {
  return {
    kind: "user" as const,
    userId: user.id,
    username: user.username,
    displayName: user.displayName,
    boardActorId: boardActorId(user.id),
  }
}

/**
 * Historical standalone post, like those imported from Board's public channels.
 * There is no Bord API for posting outside an issue or task, so fixtures write
 * the native message and its immutable activity snapshot directly.
 */
async function insertChannelMessage(
  user: UserRow,
  opts: {
    project: { id: string; key: string }
    body: string
    issue?: { id: string; key: string; title: string | null } | null
    task?: { id: string; title: string } | null
    parentId?: string | null
    at?: Date
  }
) {
  const at = (opts.at ?? new Date()).toISOString()
  const author = userActor(user)
  const issue = opts.issue ?? null
  const task = opts.task ?? null
  const [row] = await api.db
    .insert(messages)
    .values({
      projectId: opts.project.id,
      issueId: issue?.id ?? null,
      taskId: task?.id ?? null,
      parentId: opts.parentId ?? null,
      body: opts.body,
      author,
      authorDisplay: user.displayName,
      createdAt: new Date(at),
      editedAt: null,
      deleted: false,
    })
    .returning({ id: messages.id })
  const id = row!.id
  const entry: ActivityEntry = {
    id,
    at,
    project: opts.project,
    issue: issue ? { id: issue.id, key: issue.key, title: issue.title } : null,
    kind: "message",
    thread: task ? "task" : issue ? "issue" : "channel",
    task,
    message: {
      id,
      body: opts.body,
      author,
      authorDisplay: user.displayName,
      createdAt: at,
      editedAt: null,
    },
  }
  await api.db.insert(activity).values({
    projectId: opts.project.id,
    issueId: issue?.id ?? null,
    taskId: task?.id ?? null,
    entry,
    createdAt: new Date(at),
  })
  return { id }
}

function summary(entry: ActivityEntry) {
  const actor = entry.kind === "message" ? entry.message.author : entry.actor
  return `${entry.kind}${entry.kind === "task_event" ? `:${entry.event}` : ""} by ${actor?.displayName ?? "-"}`
}

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  claudeKey = await api.agentKey(ronin, "claude")
  act = await api.as(ronin).projects.create({ key: "ACT", name: "Activity" })
  const other = await api.as(ronin).projects.create({ key: "ACX", name: "Elsewhere" })
  elsewhereKey = await api.agentKey(ronin, "elsewhere", other.id)

  issue = await api.as(alice).issues.create({ project: "ACT", title: "Watch the agents" })
  await api.as(alice).issues.update(issue.key, { state: "todo" })
  await api.asAgent(claudeKey).comments.create(issue.key, { body: "Looking into it, @alice" })
  const { task } = await api.as(alice).tasks.create(issue.key, { text: "Write the patch\n\nmore detail" })
  taskId = task.id
  const claim = await api.asAgent(claudeKey).tasks.claim(task.id)
  await insertChannelMessage(alice, {
    project: act,
    body: "Remember the edge case",
    issue: { id: issue.id, key: issue.key, title: issue.title },
    task: { id: task.id, title: "Write the patch" },
  })
  await api
    .asAgent(claudeKey)
    .tasks.complete(task.id, { epoch: claim.epoch, token: claim.token, result: "Patched in abc123" })
  await insertChannelMessage(alice, { project: act, body: "Standup in 5" })
})

afterAll(async () => {
  await api?.stop()
})

describe("activity", () => {
  it("reads native history newest first, with people, issues, tasks and edits resolved", async () => {
    const page = await api.as(ronin).activity.list({ project: "ACT" })
    expect(page.cursor).toBeTruthy()
    const items = page.items
    expect(items.map(summary)).toEqual([
      "message by alice",
      "issue_updated by bord", // derived: all tasks completed → in_review
      "task_event:task.completed by claude via ronin",
      "message by alice",
      "issue_updated by bord", // derived: a task was claimed → in_progress
      "task_event:task.claimed by claude via ronin",
      "task_event:task.created by alice",
      "message by claude via ronin",
      "issue_updated by alice",
      "issue_created by alice",
    ])
    for (let i = 1; i < items.length; i++) expect(items[i - 1]!.at >= items[i]!.at).toBe(true)

    const [channelPost, , completed, taskReply, , , , comment, edit, created] = items
    expect(channelPost).toMatchObject({
      kind: "message",
      thread: "channel",
      task: null,
      issue: null,
      project: { key: "ACT" },
    })
    expect(taskReply).toMatchObject({
      kind: "message",
      thread: "task",
      task: { id: taskId, title: "Write the patch" },
      issue: { id: issue.id, key: issue.key, title: "Watch the agents" },
      message: { body: "Remember the edge case", author: { kind: "user", username: "alice" } },
    })
    expect(completed).toMatchObject({ state: "completed", detail: "Patched in abc123", task: { id: taskId } })
    expect(comment).toMatchObject({ thread: "issue", message: { body: "Looking into it, @alice" } })
    expect(edit).toMatchObject({ changes: [{ field: "state", from: "backlog", to: "todo" }], note: null })
    expect(created).toMatchObject({ issue: { key: issue.key }, project: { key: "ACT" } })
  })

  it("filters to agents or people, and limits", async () => {
    const agents = await api.as(ronin).activity.list({ project: "ACT", who: "agents" })
    expect(agents.items.length).toBe(3)
    expect(agents.items.every((e) => (e.kind === "message" ? e.message.author : e.actor)?.kind === "agent")).toBe(true)
    const people = await api.as(ronin).activity.list({ project: "act", who: "people" })
    expect(people.items.map(summary)).not.toContain("issue_updated by bord")
    const two = await api.as(ronin).activity.list({ project: "ACT", limit: 2 })
    expect(two.items.map((e) => e.id)).toEqual(
      (await api.as(ronin).activity.list({ project: "ACT" })).items.slice(0, 2).map((e) => e.id)
    )
  })

  it("answers only what happened after a cursor", async () => {
    const { cursor } = await api.as(ronin).activity.list({ project: "ACT" })
    const empty = await api.as(ronin).activity.list({ project: "ACT", after: cursor })
    expect(empty.items).toEqual([])

    await api.asAgent(claudeKey).comments.create(issue.key, { body: "Done, please review" })
    await insertChannelMessage(alice, {
      project: act,
      body: "Thanks!",
      issue: { id: issue.id, key: issue.key, title: issue.title },
      task: { id: taskId, title: "Write the patch" },
    })
    const next = await api.as(ronin).activity.list({ project: "ACT", after: cursor })
    expect(next.items.map(summary)).toEqual(["message by alice", "message by claude via ronin"])
    expect(next.items[0]).toMatchObject({ thread: "task", task: { id: taskId } })
    expect(next.cursor).not.toBe(cursor)
    expect(next.more).toBe(false)

    // A new task is one history entry, not a root post plus task.created.
    const { task } = await api.asAgent(claudeKey).tasks.create(issue.key, { text: "Follow-up" })
    const created = await api.as(ronin).activity.list({ project: "ACT", after: next.cursor })
    expect(created.items.map(summary)).toEqual(["task_event:task.created by claude via ronin"])
    expect(created.items[0]).toMatchObject({ task: { id: task.id, title: "Follow-up" }, issue: { key: issue.key } })

    await expect(api.as(ronin).activity.list({ after: "garbage" })).rejects.toMatchObject({ status: 400 })
  })

  it("keeps a reply under a historical standalone post a channel message, not a task reply", async () => {
    const { cursor } = await api.as(ronin).activity.list({ project: "ACT" })
    const post = await insertChannelMessage(alice, { project: act, body: "Lunch?" })
    await insertChannelMessage(ronin, { project: act, body: "Yes", parentId: post.id })
    const page = await api.as(ronin).activity.list({ project: "ACT", after: cursor })
    expect(page.items[0]).toMatchObject({ kind: "message", thread: "channel", task: null, issue: null })
  })

  it("keeps historical activity readable after an issue is deleted, hiding its title", async () => {
    const secret = await api.as(ronin).issues.create({ project: "ACT", title: "Top secret" })
    await api.as(alice).comments.create(secret.key, { body: "Only for the audit trail" })
    await api.as(ronin).issues.delete(secret.key)

    const page = await api.as(ronin).activity.list({ project: "ACT", limit: 100 })
    const aboutDeleted = page.items.filter((entry) => entry.issue?.id === secret.id)
    expect(aboutDeleted.length).toBeGreaterThan(0)
    for (const entry of aboutDeleted) {
      expect(entry.issue?.key).toBe(secret.key)
      expect(entry.issue?.title).toBeNull()
    }
    expect(JSON.stringify(page)).not.toContain("Top secret")
  })

  it("keeps a project-scoped agent to its project", async () => {
    await expect(api.asAgent(elsewhereKey).activity.list({ project: "ACT" })).rejects.toMatchObject({ status: 404 })
    const other = await api.as(ronin).issues.create({ project: "ACX", title: "Elsewhere work" })
    await api.asAgent(elsewhereKey).comments.create(other.key, { body: "in scope" })
    const own = await api.asAgent(elsewhereKey).activity.list({})
    expect(own.items.length).toBeGreaterThan(0)
    expect(own.items.every((e) => e.project?.key === "ACX")).toBe(true)
    const actFeed = await api.as(ronin).activity.list({ project: "ACT", limit: 100 })
    expect(JSON.stringify(actFeed)).not.toContain("Elsewhere work")
  })
})
