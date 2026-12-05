import type { Issue } from "@bord/contracts"
import type { UserRow } from "@bord/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let claudeKey: string
let issue: Issue
let taskId: string

/** A request to board's own protocol at /api/board, as a person or an agent. */
async function board(path: string, body: unknown, who: { user?: UserRow; key?: string }) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (who.user) headers["x-bord-user"] = who.user.id
  if (who.key) headers.authorization = `Bearer ${who.key}`
  const res = await api.request(`/api/board${path}`, { method: "POST", headers, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } }
}

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "LBL", name: "Labels" })
  issue = await api.as(alice).issues.create({ project: "LBL", title: "Guarded" })
  taskId = (await api.as(alice).tasks.create(issue.key, { text: "Do it" })).task.id
})

afterAll(async () => {
  await api?.stop()
})

describe("bord.* labels are bord's own", () => {
  it("drops posts and replies through /api/board that carry them", async () => {
    const forged = await board("/messages", { channel: "projects/lbl", text: "x", labels: { "bord.issue": issue.id } }, { user: alice })
    expect(forged.status).toBe(422)
    expect(forged.body.error).toMatchObject({ code: "dropped" })
    expect(forged.body.error!.message).toContain("bord.issue")

    const reply = await board("/messages", { re: taskId, text: "x", labels: { "bord.event": "issue.updated" } }, { key: claudeKey })
    expect(reply.status).toBe(422)

    // Other labels, and none, are fine.
    expect((await board("/messages", { channel: "projects/lbl", text: "ok", labels: { status: "open" } }, { user: alice })).status).toBe(201)
    expect((await board("/messages", { re: taskId, text: "ok" }, { key: claudeKey })).status).toBe(201)
  })

  it("drops tasks made through /api/board that carry them", async () => {
    const forged = await board("/tasks", { channel: "projects/lbl", text: "t", labels: { "bord.kind": "task" } }, { user: alice })
    expect(forged.status).toBe(422)
    expect((await board("/tasks", { channel: "projects/lbl", text: "t", labels: { step: "one" } }, { user: alice })).status).toBe(201)
  })

  it("refuses setting or unsetting them on an existing message", async () => {
    const set = await board(`/messages/${taskId}/labels`, { set: { "bord.issue": "someone-else" } }, { user: alice })
    expect(set.status).toBe(403)
    expect(set.body.error!.message).toContain("bord.issue")
    const unset = await board(`/messages/${taskId}/labels`, { unset: ["bord.key"] }, { user: alice })
    expect(unset.status).toBe(403)
    expect((await board(`/messages/${taskId}/labels`, { set: { step: "two" } }, { user: alice })).status).toBeLessThan(300)

    const tasks = await api.as(alice).tasks.list(issue.key)
    expect(tasks.items.map((t) => t.id)).toContain(taskId) // still bord's task of this issue
  })

  it("leaves bord's own writes alone", async () => {
    const created = await api.asAgent(claudeKey).tasks.create(issue.key, { text: "Agent task" })
    expect(created.task.issueId).toBe(issue.id)
    const comment = await api.asAgent(claudeKey).comments.create(issue.key, { body: "via the api" })
    expect(comment.author).toMatchObject({ kind: "agent" })
    await api.as(alice).issues.update(issue.key, { state: "todo" })
    const timeline = await api.as(alice).timeline.get(issue.key)
    expect(timeline.items.some((e) => e.kind === "issue_updated")).toBe(true)
  })
})
