import { BordEvent } from "@bord/contracts"
import { eventLog, type UserRow } from "@bord/db"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Actor } from "../src/auth/types.ts"
import { appendEvent, eventStream, headCursor } from "../src/services/events.ts"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let bob: UserRow
let claudeKey: string

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  bob = await api.user("bob")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "EVT", name: "Events" })
  await api.as(ronin).projects.create({ key: "EVX", name: "Other events" })
})

afterAll(async () => {
  await api?.stop()
})

describe("saved views", () => {
  it("CRUDs the caller's own views", async () => {
    const me = api.as(alice)
    const created = await me.views.create({
      name: "My open bugs",
      filter: { assignee: ["me"], state: ["todo", "in_progress"], label: ["type=bug"], sort: "priority" },
    })
    expect(created).toMatchObject({
      userId: alice.id,
      name: "My open bugs",
      layout: "list",
      filter: { assignee: ["me"], state: ["todo", "in_progress"], label: ["type=bug"], sort: "priority" },
    })
    // The comma form parses to the same filter.
    const kanban = await me.views.create({ name: "API board", filter: { project: "API" as never }, layout: "kanban" })
    expect(kanban.filter).toEqual({ project: ["API"] })

    expect((await me.views.list()).items.map((v) => v.name)).toEqual(["API board", "My open bugs"])
    expect(await me.views.get(created.id)).toEqual(created)

    const renamed = await me.views.update(created.id, { name: "Bugs", layout: "kanban" })
    expect(renamed).toMatchObject({ name: "Bugs", layout: "kanban", filter: created.filter })
    const refiltered = await me.views.update(created.id, { filter: { q: "login" } })
    expect(refiltered.filter).toEqual({ q: "login" })

    expect(await me.views.delete(kanban.id)).toEqual({ ok: true })
    await expect(me.views.get(kanban.id)).rejects.toMatchObject({ status: 404 })
    expect((await me.views.list()).items.map((v) => v.id)).toEqual([created.id])
  })

  it("keeps views private, validates, and refuses agents", async () => {
    const view = await api.as(alice).views.create({ name: "Mine", filter: {} })
    const bobs = api.as(bob)
    expect((await bobs.views.list()).items).toEqual([])
    await expect(bobs.views.get(view.id)).rejects.toMatchObject({ status: 404 })
    await expect(bobs.views.update(view.id, { name: "taken" })).rejects.toMatchObject({ status: 404 })
    await expect(bobs.views.delete(view.id)).rejects.toMatchObject({ status: 404 })
    await expect(api.asAgent(claudeKey).views.list()).rejects.toMatchObject({ status: 403 })
    await expect(api.as(alice).views.create({ name: "", filter: {} })).rejects.toMatchObject({ status: 400 })
    await expect(
      api.as(alice).views.create({ name: "bad", filter: { state: ["nope" as never] } })
    ).rejects.toMatchObject({ status: 400 })
    await expect(api.as(alice).views.get("not-a-uuid")).rejects.toMatchObject({ status: 400 })
  })
})

/** Reads SSE frames from a raw response until `count` events arrive (or the timeout). */
async function readEvents(res: Response, count: number, timeoutMs = 5_000) {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const frames: { id?: string; event?: string; data?: BordEvent; comments: string[] }[] = []
  let buffer = ""
  const deadline = Date.now() + timeoutMs
  try {
    while (frames.filter((f) => f.data).length < count && Date.now() < deadline) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), deadline - Date.now())),
      ])
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const frame: (typeof frames)[number] = { comments: [] }
        for (const line of buffer.slice(0, end).split("\n")) {
          if (line.startsWith(":")) frame.comments.push(line.slice(1).trim())
          else if (line.startsWith("id: ")) frame.id = line.slice(4)
          else if (line.startsWith("event: ")) frame.event = line.slice(7)
          else if (line.startsWith("data: ")) frame.data = BordEvent.parse(JSON.parse(line.slice(6)))
        }
        frames.push(frame)
        buffer = buffer.slice(end + 2)
      }
    }
  } finally {
    await reader.cancel()
  }
  return frames
}

const sse = (path: string, headers: Record<string, string>, signal?: AbortSignal) =>
  api.request(path, { headers: { accept: "text/event-stream", ...headers }, signal })

describe("events (SSE)", () => {
  it("streams new events live, as BordEvents with id/event lines", async () => {
    const controller = new AbortController()
    const res = await sse("/api/v1/events?project=EVT", { "x-bord-user": alice.id }, controller.signal)
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    const reading = readEvents(res, 2)

    const issue = await api.as(alice).issues.create({ project: "EVT", title: "Live" })
    await api.as(alice).issues.create({ project: "EVX", title: "Filtered out" })
    await api.as(bob).issues.update(issue.key, { state: "todo" })
    const frames = await reading
    controller.abort()

    expect(frames[0]!.comments).toContain("connected")
    const events = frames.filter((f) => f.data)
    expect(events.map((f) => f.event)).toEqual(["issue.created", "issue.updated"])
    expect(events[0]!.id).toBe(events[0]!.data!.cursor)
    expect(events[1]!.data).toMatchObject({
      type: "issue.updated",
      issueId: issue.id,
      projectId: issue.projectId,
      actor: { kind: "user", username: "bob" },
      data: { changes: { state: { from: "backlog", to: "todo" } } },
    })
  })

  it("resumes from ?after or Last-Event-ID, and filters by issue and type", async () => {
    const start = String(await headCursor(api.db))
    const issue = await api.as(alice).issues.create({ project: "EVT", title: "Resume" })
    await api.as(alice).comments.create(issue.key, { body: "hello @bob" })
    await api.asAgent(claudeKey).issues.update(issue.key, { priority: "high" })

    const all = (await readEvents(await sse(`/api/v1/events?after=${start}&project=EVT`, { "x-bord-user": bob.id }), 3)).filter(
      (f) => f.data
    )
    expect(all.map((f) => f.event)).toEqual(["issue.created", "comment.created", "issue.updated"])
    expect(all[1]!.data!.data).toEqual({ mentions: [bob.id] })
    expect(all[2]!.data!.actor).toMatchObject({ kind: "agent", displayName: "claude via ronin" })

    const resumed = await readEvents(await sse(`/api/v1/events?project=EVT`, { "x-bord-user": bob.id, "last-event-id": all[0]!.id! }), 2)
    expect(resumed.filter((f) => f.data).map((f) => f.event)).toEqual(["comment.created", "issue.updated"])

    const typed = await readEvents(
      await sse(`/api/v1/events?after=${start}&issue=${issue.key}&type=comment.created`, { "x-bord-user": bob.id }),
      1,
      1_000
    )
    expect(typed.filter((f) => f.data).map((f) => f.data!.messageId)).toEqual([all[1]!.data!.messageId])

    expect((await sse("/api/v1/events?after=nope", { "x-bord-user": bob.id })).status).toBe(400)
    expect((await sse("/api/v1/events?issue=EVT-999", { "x-bord-user": bob.id })).status).toBe(404)
    expect((await sse("/api/v1/events", {})).status).toBe(401)
  })

  it("keeps per-user events to their user and scoped agents to their project", async () => {
    const start = await headCursor(api.db)
    const evx = await api.as(ronin).projects.get("EVX")
    await api.db.transaction(async (tx) => {
      const actor: Actor = { kind: "user", user: ronin }
      await appendEvent(tx, { type: "inbox.changed", actor, userId: alice.id })
      await appendEvent(tx, { type: "project.changed", actor, projectId: evx.id })
    })
    const evt = await api.as(ronin).projects.get("EVT")
    await appendEvent(api.db, { type: "project.changed", actor: null, projectId: evt.id })

    const forAlice = await readEvents(await sse(`/api/v1/events?after=${start}`, { "x-bord-user": alice.id }), 3, 1_500)
    expect(forAlice.filter((f) => f.data).map((f) => f.event)).toEqual(["inbox.changed", "project.changed", "project.changed"])
    const forBob = await readEvents(await sse(`/api/v1/events?after=${start}`, { "x-bord-user": bob.id }), 3, 1_000)
    expect(forBob.filter((f) => f.data).map((f) => f.event)).toEqual(["project.changed", "project.changed"])

    const scoped = await api.agentKey(ronin, "evtbot", evt.id)
    const forBot = await readEvents(await sse(`/api/v1/events?after=${start}`, { authorization: `Bearer ${scoped}` }), 3, 1_000)
    expect(forBot.filter((f) => f.data).map((f) => f.data!.projectId)).toEqual([evt.id])
    // Asking for another project gives a scoped agent nothing, not that project.
    const asked = await readEvents(
      await sse(`/api/v1/events?after=${start}&project=EVX`, { authorization: `Bearer ${scoped}` }),
      1,
      800
    )
    expect(asked.filter((f) => f.data)).toEqual([])
  })

  it("sends heartbeats and stops when the client goes away", async () => {
    const controller = new AbortController()
    const res = eventStream(
      api.db,
      { projectIds: null, issueId: null, types: null, userId: null },
      await headCursor(api.db),
      { signal: controller.signal, heartbeatMs: 30, pollMs: 50 }
    )
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = ""
    while (!text.includes(": ping")) text += decoder.decode((await reader.read()).value)
    controller.abort()
    // The stream closes once aborted.
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
    expect(text).toContain(": connected")
  })

  it("the SDK's events() iterator reads the stream", async () => {
    const start = String(await headCursor(api.db))
    await api.as(alice).issues.create({ project: "EVT", title: "Via SDK" })
    const controller = new AbortController()
    const seen: BordEvent[] = []
    for await (const event of api.as(alice).events({ after: start, project: ["EVT"] }, { signal: controller.signal })) {
      seen.push(event)
      controller.abort()
      break
    }
    expect(seen.map((e) => e.type)).toEqual(["issue.created"])
    expect(await api.db.$count(eventLog)).toBeGreaterThan(0)
  })
})
