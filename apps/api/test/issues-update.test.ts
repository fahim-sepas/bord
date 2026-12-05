import { type BordEventData, BordEvent } from "@bord/contracts"
import { agentKeys, eventLog, issueRelations, type UserRow } from "@bord/db"
import type { ThreadView } from "@vercel/board"
import { desc, eq } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let bob: UserRow
let claudeKey: string
let scopedKey: string
let upd: { id: string }

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  bob = await api.user("bob")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "UPD", name: "Updates" })
  upd = await api.as(ronin).projects.create({ key: "UPX", name: "Other" })
  const other = await api.as(ronin).projects.get("UPX")
  scopedKey = await api.agentKey(alice, "scoped", other.id)
})

afterAll(async () => {
  await api?.stop()
})

async function thread(id: string): Promise<ThreadView> {
  const res = await api.request(`/api/board/messages/${id}?limit=100`, { headers: { "x-bord-user": ronin.id } })
  expect(res.status).toBe(200)
  return (await res.json()) as ThreadView
}

async function lastEvent(issueId: string) {
  const [row] = await api.db.select().from(eventLog).where(eq(eventLog.issueId, issueId)).orderBy(desc(eventLog.id)).limit(1)
  return row!
}

describe("updateIssue", () => {
  it("edits fields, posts the edit into the thread as the caller, and appends issue.updated with the diff", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "Search is slow", labels: ["type=bug"] })
    const updated = await api.as(bob).issues.update(issue.key, {
      title: "Search is slow on big projects",
      state: "in_progress",
      priority: "high",
      assigneeUserId: alice.id,
      labels: ["type=bug", "area=search", "area=search"],
      dueDate: "2026-12-31",
      estimate: 3,
    })
    expect(updated).toMatchObject({
      title: "Search is slow on big projects",
      state: "in_progress",
      priority: "high",
      assigneeUserId: alice.id,
      labels: ["type=bug", "area=search"],
      dueDate: "2026-12-31",
      estimate: 3,
    })
    expect(updated.updatedAt > issue.updatedAt).toBe(true)

    const t = await thread(issue.boardThreadId!)
    const edit = t.replies.at(-1)!
    expect(edit.labels).toMatchObject({ "bord.event": "issue.updated" })
    expect(edit.author).toMatchObject({ kind: "person", handle: "bob" })
    expect(edit.text).toContain(`Updated **${issue.key}**`)
    expect(edit.text).toContain("state: `backlog` → `in_progress`")
    expect(edit.text).toContain("assignee: none → alice")
    expect(edit.text).toContain("labels: +`area=search`")

    const event = await lastEvent(issue.id)
    expect(event).toMatchObject({ type: "issue.updated", actorUserId: bob.id, messageId: edit.id, projectId: issue.projectId })
    const data = event.data as BordEventData
    expect(data.changes).toEqual({
      title: { from: "Search is slow", to: "Search is slow on big projects" },
      state: { from: "backlog", to: "in_progress" },
      priority: { from: "none", to: "high" },
      assigneeUserId: { from: null, to: alice.id },
      labels: { from: ["type=bug"], to: ["type=bug", "area=search"] },
      dueDate: { from: null, to: "2026-12-31" },
      estimate: { from: null, to: 3 },
    })
  })

  it("posts and appends nothing for an edit that changes nothing", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "No-op", priority: "low" })
    const before = await lastEvent(issue.id)
    const same = await api.as(alice).issues.update(issue.key, { title: "No-op", priority: "low" })
    expect(same.updatedAt).toBe(issue.updatedAt)
    expect((await lastEvent(issue.id)).id).toBe(before.id)
    expect((await thread(issue.boardThreadId!)).replies).toHaveLength(0)
  })

  it("lets agents edit, as 'claude via ronin', but never close an issue", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "Agent edits" })
    const claude = api.asAgent(claudeKey)
    expect((await claude.issues.update(issue.key, { state: "in_review" })).state).toBe("in_review")
    const edit = (await thread(issue.boardThreadId!)).replies.at(-1)!
    expect(edit.author).toMatchObject({ kind: "agent", name: "claude", via: { name: "ronin" } })
    expect(await lastEvent(issue.id)).toMatchObject({ actorUserId: ronin.id, actorAgentName: "claude" })

    for (const state of ["done", "canceled"] as const) {
      await expect(claude.issues.update(issue.key, { state })).rejects.toMatchObject({ status: 403, code: "forbidden" })
    }
    // People may move it anywhere (manual override), and agents may reopen.
    expect((await api.as(alice).issues.update(issue.key, { state: "done" })).state).toBe("done")
    expect((await claude.issues.update(issue.key, { state: "todo" })).state).toBe("todo")
  })

  it("assigns only people", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "Assignee rules" })
    const [key] = await api.db.select({ id: agentKeys.id }).from(agentKeys).limit(1)
    await expect(api.as(alice).issues.update(issue.key, { assigneeUserId: key!.id })).rejects.toMatchObject({ status: 400 })
    await expect(
      api.as(alice).issues.update(issue.key, { assigneeUserId: "01890000-0000-7000-8000-000000000000" })
    ).rejects.toMatchObject({ status: 400 })
    expect((await api.as(alice).issues.update(issue.key, { assigneeUserId: bob.id })).assigneeUserId).toBe(bob.id)
    expect((await api.as(alice).issues.update(issue.key, { assigneeUserId: null })).assigneeUserId).toBeNull()
  })

  it("validates labels as key=value", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "Labels" })
    for (const label of ["nokey", "Type=bug", "type=", "=bug", "type =bug"]) {
      await expect(api.as(alice).issues.update(issue.key, { labels: [label] })).rejects.toMatchObject({ status: 400 })
    }
  })

  it("keeps project-scoped agents to their project", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "Out of scope" })
    await expect(api.asAgent(scopedKey).issues.update(issue.key, { title: "x" })).rejects.toMatchObject({ status: 404 })
    const mine = await api.as(alice).issues.create({ project: "UPX", title: "In scope" })
    expect((await api.asAgent(scopedKey).issues.update(mine.key, { priority: "urgent" })).priority).toBe("urgent")
  })

  it("404s unknown issues and refuses edits to archived ones", async () => {
    await expect(api.as(alice).issues.update("UPD-999", { title: "x" })).rejects.toMatchObject({ status: 404 })
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "Archived edit" })
    await api.as(alice).issues.archive(issue.key)
    await expect(api.as(alice).issues.update(issue.key, { title: "x" })).rejects.toMatchObject({ status: 409 })
  })
})

describe("archiveIssue", () => {
  it("archives and restores (people only), posting each into the thread", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "To archive" })
    await expect(api.asAgent(claudeKey).issues.archive(issue.key)).rejects.toMatchObject({ status: 403 })

    const archived = await api.as(bob).issues.archive(issue.key)
    expect(archived.archivedAt).not.toBeNull()
    expect((await api.as(bob).issues.list({ project: ["UPD"] })).items.map((i) => i.id)).not.toContain(issue.id)
    expect((await api.as(bob).issues.list({ project: ["UPD"], archived: true })).items.map((i) => i.id)).toContain(issue.id)
    const archiveEvent = await lastEvent(issue.id)
    expect(archiveEvent).toMatchObject({ type: "issue.archived", actorUserId: bob.id })
    expect((archiveEvent.data as BordEventData).changes?.archivedAt).toMatchObject({ from: null, to: archived.archivedAt })

    // Archiving twice is a no-op.
    expect((await api.as(bob).issues.archive(issue.key)).archivedAt).toBe(archived.archivedAt)
    expect((await lastEvent(issue.id)).id).toBe(archiveEvent.id)

    let t = await thread(issue.boardThreadId!)
    expect(t.message.labels).toMatchObject({ "bord.archived": "true" })
    expect(t.replies.at(-1)!.labels).toMatchObject({ "bord.event": "issue.archived" })

    const restored = await api.as(alice).issues.archive(issue.key, { archived: false })
    expect(restored.archivedAt).toBeNull()
    expect(await lastEvent(issue.id)).toMatchObject({ type: "issue.updated", actorUserId: alice.id })
    t = await thread(issue.boardThreadId!)
    expect(t.message.labels["bord.archived"]).toBeUndefined()
  })
})

describe("deleteIssue", () => {
  it("is admin-only; keeps the thread, marked, and cancels the issue's open tasks", async () => {
    const issue = await api.as(alice).issues.create({ project: "UPD", title: "To delete" })
    const other = await api.as(alice).issues.create({ project: "UPD", title: "Related" })
    await api.as(alice).relations.add(issue.key, { type: "blocks", issue: other.key })
    const actor = { kind: "user" as const, user: alice }
    const { task } = await api.board.gateway
      .as(actor)
      .tasks.create({ channel: "projects/upd", text: "a task", labels: { "bord.issue": issue.id } })

    await expect(api.as(alice).issues.delete(issue.key)).rejects.toMatchObject({ status: 403 })
    await expect(api.asAgent(claudeKey).issues.delete(issue.key)).rejects.toMatchObject({ status: 403 })

    expect(await api.as(ronin).issues.delete(issue.key)).toEqual({ ok: true })
    await expect(api.as(ronin).issues.get(issue.key)).rejects.toMatchObject({ status: 404 })
    await expect(api.as(ronin).issues.delete(issue.key)).rejects.toMatchObject({ status: 404 })
    expect(await api.db.select().from(issueRelations).where(eq(issueRelations.fromIssueId, issue.id))).toEqual([])

    const t = await thread(issue.boardThreadId!)
    expect(t.message.labels).toMatchObject({ "bord.deleted": "true" })
    expect(t.replies.at(-1)).toMatchObject({ labels: { "bord.event": "issue.deleted" } })
    expect((await thread(task.id)).message.task?.state).toBe("canceled")

    const event = await lastEvent(issue.id)
    expect(event).toMatchObject({ type: "issue.deleted", actorUserId: ronin.id, messageId: t.replies.at(-1)!.id })
  })
})

describe("updateProject", () => {
  it("lets admins rename, toggle the gate and archive, appending project.changed", async () => {
    await expect(api.as(alice).projects.update("UPX", { name: "nope" })).rejects.toMatchObject({ status: 403 })
    await expect(api.asAgent(claudeKey).projects.update("UPX", { name: "nope" })).rejects.toMatchObject({ status: 403 })
    await expect(api.as(ronin).projects.update("NOPE", { name: "x" })).rejects.toMatchObject({ status: 404 })

    const updated = await api.as(ronin).projects.update("UPX", {
      name: "Other project",
      requireAgentTaskApproval: true,
      archived: true,
    })
    expect(updated).toMatchObject({ key: "UPX", name: "Other project", requireAgentTaskApproval: true, archived: true })
    const [event] = await api.db
      .select()
      .from(eventLog)
      .where(eq(eventLog.projectId, upd.id))
      .orderBy(desc(eventLog.id))
      .limit(1)
    expect(event).toMatchObject({ type: "project.changed", actorUserId: ronin.id })
    expect((event!.data as BordEventData).changes).toEqual({
      name: { from: "Other", to: "Other project" },
      requireAgentTaskApproval: { from: false, to: true },
      archived: { from: false, to: true },
    })
    expect((await api.as(ronin).projects.list({ archived: true })).items.map((p) => p.key)).toContain("UPX")

    const restored = await api.as(ronin).projects.update(upd.id, { archived: false })
    expect(restored.archived).toBe(false)
    // An unchanged update appends nothing.
    const count = (await api.db.select().from(eventLog).where(eq(eventLog.projectId, upd.id))).length
    await api.as(ronin).projects.update("UPX", { name: "Other project" })
    expect((await api.db.select().from(eventLog).where(eq(eventLog.projectId, upd.id))).length).toBe(count)
  })

  it("event rows read back as contract BordEvents", async () => {
    const { toBordEvents } = await import("../src/services/events.ts")
    const rows = await api.db.select().from(eventLog).orderBy(desc(eventLog.id)).limit(20)
    for (const event of await toBordEvents(api.db, rows)) expect(BordEvent.parse(event)).toEqual(event)
  })
})
