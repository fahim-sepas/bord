import type { ActivityEntry, Issue } from "@bord/contracts"
import type { UserRow } from "@bord/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let claudeKey: string
let elsewhereKey: string
let issue: Issue
let taskId: string

/** Posts on board directly, as `vb` would: bord's api never sees it. */
async function boardPost(user: UserRow, body: Record<string, unknown>) {
  const res = await api.request("/api/board/messages", {
    method: "POST",
    headers: { "x-bord-user": user.id, "content-type": "application/json" },
    body: JSON.stringify(body),
  })
  expect(res.status).toBeLessThan(300)
  return ((await res.json()) as { message: { id: string } }).message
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
  await api.as(ronin).projects.create({ key: "ACT", name: "Activity" })
  const other = await api.as(ronin).projects.create({ key: "ACX", name: "Elsewhere" })
  elsewhereKey = await api.agentKey(ronin, "elsewhere", other.id)

  issue = await api.as(alice).issues.create({ project: "ACT", title: "Watch the agents" })
  await api.as(alice).issues.update(issue.key, { state: "todo" })
  await api.asAgent(claudeKey).comments.create(issue.key, { body: "Looking into it, @alice" })
  const { task } = await api.as(alice).tasks.create(issue.key, { text: "Write the patch\n\nmore detail" })
  taskId = task.id
  const claim = await api.asAgent(claudeKey).tasks.claim(task.id)
  await boardPost(alice, { re: task.id, text: "Remember the edge case" })
  await api.asAgent(claudeKey).tasks.complete(task.id, { epoch: claim.epoch, token: claim.token, result: "Patched in abc123" })
  await boardPost(alice, { channel: "projects/act", text: "Standup in 5" })
})

afterAll(async () => {
  await api?.stop()
})

describe("activity", () => {
  it("reads board's feed newest first, with people, issues, tasks and edits resolved", async () => {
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
    expect(channelPost).toMatchObject({ kind: "message", thread: "channel", task: null, issue: null, project: { key: "ACT" } })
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
    await boardPost(alice, { re: taskId, text: "Thanks!" })
    const next = await api.as(ronin).activity.list({ project: "ACT", after: cursor })
    expect(next.items.map(summary)).toEqual(["message by alice", "message by claude via ronin"])
    expect(next.items[0]).toMatchObject({ thread: "task", task: { id: taskId } })
    expect(next.cursor).not.toBe(cursor)
    expect(next.more).toBe(false)

    // Read forward, a new task's root post comes before its task.created: one entry, not two.
    const { task } = await api.asAgent(claudeKey).tasks.create(issue.key, { text: "Follow-up" })
    const created = await api.as(ronin).activity.list({ project: "ACT", after: next.cursor })
    expect(created.items.map(summary)).toEqual(["task_event:task.created by claude via ronin"])
    expect(created.items[0]).toMatchObject({ task: { id: task.id, title: "Follow-up" }, issue: { key: issue.key } })

    await expect(api.as(ronin).activity.list({ after: "garbage" })).rejects.toMatchObject({ status: 400 })
  })

  it("calls a reply under a plain post a channel message, not a task reply", async () => {
    const { cursor } = await api.as(ronin).activity.list({ project: "ACT" })
    const post = await boardPost(alice, { channel: "projects/act", text: "Lunch?" })
    await boardPost(ronin, { re: post.id, text: "Yes" })
    const page = await api.as(ronin).activity.list({ project: "ACT", after: cursor })
    expect(page.items[0]).toMatchObject({ kind: "message", thread: "channel", task: null, issue: null })
  })

  it("takes an issue from board labels only within the message's own project", async () => {
    const secret = await api.as(ronin).issues.create({ project: "ACX", title: "Top secret" })
    const { cursor } = await api.as(ronin).activity.list({ project: "ACT" })
    // The label guard refuses these through /api/board now (label-guard.test.ts);
    // written through bord's own gateway, they stand for posts from before it.
    const asAlice = api.board.gateway.as({ kind: "user", user: alice })
    await asAlice.post("projects/act", { text: "look", labels: { "bord.issue": secret.id } })
    await asAlice.post("projects/act", {
      text: "fake",
      labels: { "bord.kind": "issue", "bord.issue": issue.id, "bord.key": issue.key },
    })
    await asAlice.reply(taskId, { text: "fake edit", labels: { "bord.event": "issue.updated" } })
    const page = await api.as(ronin).activity.list({ project: "ACT", after: cursor })
    expect(page.items.map((e) => [e.kind, e.project?.key, e.issue?.key ?? null])).toEqual([
      ["message", "ACT", issue.key], // a reply in a task thread, not an edit
      ["message", "ACT", issue.key], // same project: linked, but not the issue's root, so not its creation
      ["message", "ACT", null], // ACX's issue stays out of ACT's feed
    ])
    expect(JSON.stringify(page)).not.toContain("Top secret")
  })

  it("keeps a project-scoped agent to its project", async () => {
    await expect(api.asAgent(elsewhereKey).activity.list({ project: "ACT" })).rejects.toMatchObject({ status: 404 })
    const own = await api.asAgent(elsewhereKey).activity.list({})
    expect(own.items.every((e) => e.project?.key === "ACX")).toBe(true)
  })
})
