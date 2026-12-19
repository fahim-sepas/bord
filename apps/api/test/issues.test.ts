import { BordApiError } from "@bord/sdk"
import { activity } from "@bord/db"
import { asc, eq } from "drizzle-orm"
import { Hono } from "hono"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { AppEnv } from "../src/deps.ts"
import type { ApiError } from "../src/http/errors.ts"
import { mountContract } from "../src/http/router.ts"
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
  await api.as(ronin).projects.create({ key: "API", name: "API" })
  await api.as(ronin).projects.create({ key: "WEB", name: "Web" })
})

afterAll(async () => {
  await api?.stop()
})

async function issueCreated(issueId: string) {
  const rows = await api.db.select().from(activity).where(eq(activity.issueId, issueId)).orderBy(asc(activity.position))
  return rows.find((row) => row.entry.kind === "issue_created")!
}

describe("native issue threads", () => {
  it("no longer mounts the old Board protocol", async () => {
    for (const path of ["/api/board/me", "/api/board/messages", "/api/board/tasks"]) {
      expect((await api.request(path, { headers: { "x-bord-user": alice.id } })).status).toBe(404)
    }
  })

  it("creates the issue, numbers it per project, and opens its native thread as the person", async () => {
    const issue = await api.as(alice).issues.create({
      project: "API",
      title: "Login fails on Safari",
      description: "Steps: open /login in Safari 18.",
      priority: "high",
      labels: ["type=bug", "area=auth"],
      assigneeUserId: alice.id,
    })
    expect(issue).toMatchObject({
      key: "API-1",
      number: 1,
      projectKey: "API",
      state: "backlog",
      priority: "high",
      assigneeUserId: alice.id,
      createdBy: { kind: "user", username: "alice" },
    })
    expect(issue.boardThreadId).toBeTruthy()

    const created = await issueCreated(issue.id)
    expect(created).toMatchObject({ projectId: issue.projectId, issueId: issue.id, taskId: null })
    expect(created.entry).toMatchObject({
      id: issue.boardThreadId,
      kind: "issue_created",
      actor: { kind: "user", username: "alice" },
      project: { id: issue.projectId, key: "API" },
      issue: { id: issue.id, key: issue.key, title: "Login fails on Safari" },
    })

    expect(await api.as(ronin).issues.get("API-1")).toEqual(issue)
    expect(await api.as(ronin).issues.get(issue.id)).toEqual(issue)
  })

  it("an agent's issue is 'claude via ronin' in our api and in its native history", async () => {
    const issue = await api.asAgent(claudeKey).issues.create({ project: "API", title: "Flaky test in auth suite" })
    expect(issue.key).toBe("API-2")
    expect(issue.createdBy).toMatchObject({
      kind: "agent",
      agentName: "claude",
      ownerUsername: "ronin",
      displayName: "claude via ronin",
    })

    const created = await issueCreated(issue.id)
    expect(created.entry).toMatchObject({
      kind: "issue_created",
      actor: { kind: "agent", agentName: "claude", ownerUsername: "ronin", displayName: "claude via ronin" },
    })
  })

  it("numbers each project separately and filters the list", async () => {
    const web = await api.as(ronin).issues.create({ project: "web", title: "Kanban drag and drop", state: "todo" })
    // Test files share one database: look only at this file's projects.
    const mine = { project: ["API", "WEB"] }
    expect(web.key).toBe("WEB-1")

    const all = await api.as(ronin).issues.list({ ...mine, sort: "created_asc" })
    expect(all.items.map((i) => i.key)).toEqual(["API-1", "API-2", "WEB-1"])
    expect((await api.as(ronin).issues.list({ project: ["WEB"] })).items.map((i) => i.key)).toEqual(["WEB-1"])
    expect((await api.as(ronin).issues.list({ ...mine, state: ["todo"] })).items.map((i) => i.key)).toEqual(["WEB-1"])
    expect((await api.as(alice).issues.list({ ...mine, assignee: ["me"] })).items.map((i) => i.key)).toEqual(["API-1"])
    expect((await api.as(ronin).issues.list({ ...mine, label: ["type=bug"] })).items.map((i) => i.key)).toEqual([
      "API-1",
    ])
    expect((await api.as(ronin).issues.list({ ...mine, q: "safari" })).items.map((i) => i.key)).toEqual(["API-1"])

    const page1 = await api.as(ronin).issues.list({ ...mine, sort: "created_asc", limit: 2 })
    expect(page1.items).toHaveLength(2)
    const page2 = await api.as(ronin).issues.list({ ...mine, sort: "created_asc", limit: 2, cursor: page1.nextCursor! })
    expect(page2.items.map((i) => i.key)).toEqual(["WEB-1"])
    expect(page2.nextCursor).toBeNull()
  })

  it("keeps a project-scoped agent inside its project", async () => {
    const web = await api.as(ronin).projects.get("WEB")
    const scoped = await api.agentKey(ronin, "webbot", web.id)
    const bot = api.asAgent(scoped)

    expect((await bot.issues.list()).items.map((i) => i.projectKey)).toEqual(["WEB"])
    await expect(bot.issues.get("API-1")).rejects.toMatchObject({ status: 404 })
    await expect(bot.issues.create({ project: "API", title: "nope" })).rejects.toMatchObject({ status: 404 })
    expect((await bot.issues.create({ project: "WEB", title: "allowed" })).key).toBe("WEB-2")
    await expect(bot.comments.create("API-1", { body: "sneaky" })).rejects.toMatchObject({ status: 404 })
  })
})

describe("contract enforcement", () => {
  it("401 without credentials, 403 for agents on person routes", async () => {
    await expect(api.anonymous().issues.list()).rejects.toMatchObject({ status: 401, code: "unauthorized" })
    // Inbox is `any` (an agent reads its owner's); a saved view is still person-only.
    await expect(api.asAgent(claudeKey).views.list()).rejects.toMatchObject({ status: 403, code: "forbidden" })
    await expect(api.asAgent("bord_ak_nope").me()).rejects.toBeInstanceOf(BordApiError)
  })

  it("answers 501 for a route with no handler, after the access check", async () => {
    const app = new Hono<AppEnv>()
    app.use(async (c, next) => {
      c.set("actor", c.req.header("x-test-actor") ? { kind: "user", user: ronin } : null)
      await next()
    })
    mountContract(app, {}, { validateResponses: true })
    app.onError((error, c) => c.json((error as ApiError).toBody(), (error as ApiError).status as 400))
    expect((await app.request("/api/v1/issues/API-1", { method: "PATCH" })).status).toBe(401)
    const res = await app.request("/api/v1/issues/API-1", {
      method: "PATCH",
      headers: { "x-test-actor": "1" },
      body: "{}",
    })
    expect(res.status).toBe(501)
    expect(await res.json()).toMatchObject({ error: { code: "not_implemented" } })
  })

  it("validates input against the contract", async () => {
    await expect(api.as(ronin).issues.create({ project: "API", title: "" })).rejects.toMatchObject({
      status: 400,
      code: "bad_request",
    })
    await expect(api.as(alice).projects.create({ key: "OPS", name: "Ops" })).rejects.toMatchObject({ status: 403 })
    await expect(api.as(ronin).projects.create({ key: "API", name: "dup" })).rejects.toMatchObject({ status: 409 })
  })
})
