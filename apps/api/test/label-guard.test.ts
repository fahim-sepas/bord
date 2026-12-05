import type { Issue } from "@bord/contracts"
import type { UserRow } from "@bord/db"
import type { MiddlewareContext } from "@vercel/board"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { asBord, bordLabelGuard } from "../src/board/label-guard.ts"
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
    expect(forged.status).toBe(403)
    expect(forged.body.error).toMatchObject({ code: "forbidden" })
    expect(forged.body.error!.message).toContain("bord.issue")

    const reply = await board("/messages", { re: taskId, text: "x", labels: { "bord.event": "issue.updated" } }, { key: claudeKey })
    expect(reply.status).toBe(403)

    // Other labels, and none, are fine.
    expect((await board("/messages", { channel: "projects/lbl", text: "ok", labels: { status: "open" } }, { user: alice })).status).toBe(201)
    expect((await board("/messages", { re: taskId, text: "ok" }, { key: claudeKey })).status).toBe(201)
  })

  it("drops tasks made through /api/board that carry them", async () => {
    const forged = await board("/tasks", { channel: "projects/lbl", text: "t", labels: { "bord.kind": "task" } }, { user: alice })
    expect(forged.status).toBe(403)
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

  it("refuses them however the path or route is dressed up", async () => {
    // Board drops a trailing slash when it routes; the mount refuses the path instead.
    const slash = await board(`/messages/${taskId}/labels/`, { set: { "bord.issue": "x" } }, { user: alice })
    expect(slash.status).toBe(404)
    expect((await board(`//messages/${taskId}/labels`, { set: { "bord.issue": "x" } }, { user: alice })).status).toBe(404)
    // Batches and schedules carry labels too.
    const batch = await board("/tasks/batch", { channel: "projects/lbl", tasks: [{ text: "a", labels: { "bord.kind": "task" } }] }, { user: alice })
    expect(batch.status).toBe(403)
    const schedule = await board("/schedules", { channel: "projects/lbl", text: "later", in: "1h", labels: { "bord.issue": issue.id } }, { user: alice })
    expect(schedule.status).toBe(403)
    // Making an existing thread (an issue's root) a task is bord's to do.
    const reTask = await board("/tasks", { re: issue.boardThreadId }, { key: claudeKey })
    expect(reTask.status).toBe(403)
  })

  it("only opens the routes people and vb need", async () => {
    // Registering a sync key would allow /sync/imports, which sets labels unchecked.
    const watchers = await board("/watchers", { watch: {}, sync: [{ key: "evil", platform: "slack" }] }, { user: alice })
    expect(watchers.status).toBe(403)
    const imports = await board("/sync/imports", { op: "labels", from: "evil", message: taskId, set: { "bord.issue": "x" } }, { user: alice })
    expect(imports.status).toBe(403)
    expect((await board("/grants", { principals: ["*"], can: { "*": ["manage"] } }, { user: alice })).status).toBe(403)
    // Reads, posts and task work pass.
    expect((await api.request("/api/board/me", { headers: { "x-bord-user": alice.id } })).status).toBe(200)
    expect((await board(`/messages/${taskId}/reactions`, { emoji: "eyes" }, { user: alice })).status).toBeLessThan(300)
  })

  it("lets bord's own exemption through only for its HTTP writes, not timers", async () => {
    const run = (source: MiddlewareContext["source"]) => {
      let passed = false
      const context = {
        write: { kind: "post", channel: "projects/lbl", re: null, text: "x", labels: { "bord.issue": issue.id }, attachments: [] },
        source,
        respond: async () => {},
        next: async () => {
          passed = true
        },
      } as unknown as MiddlewareContext
      return asBord(async () => {
        await bordLabelGuard(context)
        return passed
      })
    }
    expect(await run({ kind: "api" })).toBe(true)
    expect(await run({ kind: "schedule", id: "s1" } as unknown as MiddlewareContext["source"])).toBe(false)
    expect(await run({ kind: "client", name: null } as unknown as MiddlewareContext["source"])).toBe(true)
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
