import { BordApiError } from "@bord/sdk"
import type { MessageView, ThreadView } from "@vercel/board"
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
  await api.as(ronin).projects.create({ key: "API", name: "API" })
  await api.as(ronin).projects.create({ key: "WEB", name: "Web" })
})

afterAll(async () => {
  await api?.stop()
})

async function boardThread(as: string, id: string): Promise<ThreadView> {
  const res = await api.request(`/api/board/messages/${id}`, { headers: { "x-bord-user": as } })
  expect(res.status).toBe(200)
  return (await res.json()) as ThreadView
}

describe("board on postgres()", () => {
  it("posts a message and reads it back, as the caller", async () => {
    const post = await api.request("/api/board/messages", {
      method: "POST",
      headers: { "x-bord-user": alice.id, "content-type": "application/json" },
      body: JSON.stringify({ channel: "scratch", text: "hello board" }),
    })
    expect(post.status).toBe(201)
    const { message } = (await post.json()) as { message: MessageView }

    const thread = await boardThread(ronin.id, message.id)
    expect(thread.message.text).toBe("hello board")
    expect(thread.message.author).toMatchObject({ kind: "person", handle: "alice" })
  })

  it("refuses requests it can't attribute, and ignores forged identity headers", async () => {
    expect((await api.request("/api/board/me")).status).toBe(401)
    const forged = await api.request("/api/board/me", {
      headers: { "x-bord-internal": "guess", "x-bord-principal-user": ronin.id, "x-bord-principal-handle": "ronin" },
    })
    expect(forged.status).toBe(401)
    const profile = await api.request("/api/board/me", { headers: { "x-bord-user": alice.id, "x-board-profile": "mallory" } })
    expect(await profile.json()).toMatchObject({ handle: "alice", profile: null })
  })
})

describe("issue create → board thread", () => {
  it("creates the issue, numbers it per project, and opens its thread as the person", async () => {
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

    const thread = await boardThread(ronin.id, issue.boardThreadId!)
    expect(thread.message.channel).toBe("projects/api")
    expect(thread.message.text).toContain("**API-1** Login fails on Safari")
    expect(thread.message.labels).toMatchObject({ "bord.kind": "issue", "bord.issue": issue.id, "bord.key": "API-1" })
    expect(thread.message.author).toMatchObject({ kind: "person", handle: "alice" })

    expect(await api.as(ronin).issues.get("API-1")).toEqual(issue)
    expect(await api.as(ronin).issues.get(issue.id)).toEqual(issue)
  })

  it("an agent's issue is 'claude via ronin' in our api and on board", async () => {
    const issue = await api.asAgent(claudeKey).issues.create({ project: "API", title: "Flaky test in auth suite" })
    expect(issue.key).toBe("API-2")
    expect(issue.createdBy).toMatchObject({ kind: "agent", agentName: "claude", ownerUsername: "ronin", displayName: "claude via ronin" })

    const thread = await boardThread(alice.id, issue.boardThreadId!)
    expect(thread.message.author).toMatchObject({ kind: "agent", name: "claude", handle: "ronin/claude", via: { name: "ronin" } })
    expect(thread.message.by).toMatchObject({ actor: issue.createdBy.boardActorId })
  })

  it("numbers each project separately and filters the list", async () => {
    const web = await api.as(ronin).issues.create({ project: "web", title: "Kanban drag and drop", state: "todo" })
    expect(web.key).toBe("WEB-1")

    const all = await api.as(ronin).issues.list({ sort: "created_asc" })
    expect(all.items.map((i) => i.key)).toEqual(["API-1", "API-2", "WEB-1"])
    expect((await api.as(ronin).issues.list({ project: ["WEB"] })).items.map((i) => i.key)).toEqual(["WEB-1"])
    expect((await api.as(ronin).issues.list({ state: ["todo"] })).items.map((i) => i.key)).toEqual(["WEB-1"])
    expect((await api.as(alice).issues.list({ assignee: ["me"] })).items.map((i) => i.key)).toEqual(["API-1"])
    expect((await api.as(ronin).issues.list({ label: ["type=bug"] })).items.map((i) => i.key)).toEqual(["API-1"])
    expect((await api.as(ronin).issues.list({ q: "safari" })).items.map((i) => i.key)).toEqual(["API-1"])

    const page1 = await api.as(ronin).issues.list({ sort: "created_asc", limit: 2 })
    expect(page1.items).toHaveLength(2)
    const page2 = await api.as(ronin).issues.list({ sort: "created_asc", limit: 2, cursor: page1.nextCursor! })
    expect(page2.items.map((i) => i.key)).toEqual(["WEB-1"])
    expect(page2.nextCursor).toBeNull()
  })

  it("keeps a project-scoped agent inside its project, on our api and on board", async () => {
    const web = await api.as(ronin).projects.get("WEB")
    const scoped = await api.agentKey(ronin, "webbot", web.id)
    const bot = api.asAgent(scoped)

    expect((await bot.issues.list()).items.map((i) => i.projectKey)).toEqual(["WEB"])
    await expect(bot.issues.get("API-1")).rejects.toMatchObject({ status: 404 })
    await expect(bot.issues.create({ project: "API", title: "nope" })).rejects.toMatchObject({ status: 404 })
    expect((await bot.issues.create({ project: "WEB", title: "allowed" })).key).toBe("WEB-2")

    const outside = await api.request("/api/board/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${scoped}`, "content-type": "application/json" },
      body: JSON.stringify({ channel: "projects/api", text: "sneaky" }),
    })
    expect(outside.status).toBe(403)
  })
})

describe("contract enforcement", () => {
  it("401 without credentials, 403 for agents on person routes, 501 for unimplemented routes", async () => {
    await expect(api.anonymous().issues.list()).rejects.toMatchObject({ status: 401, code: "unauthorized" })
    await expect(api.asAgent(claudeKey).inbox.list()).rejects.toMatchObject({ status: 403, code: "forbidden" })
    await expect(api.as(ronin).issues.update("API-1", { state: "todo" })).rejects.toMatchObject({
      status: 501,
      code: "not_implemented",
    })
    await expect(api.asAgent("bord_ak_nope").me()).rejects.toBeInstanceOf(BordApiError)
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
