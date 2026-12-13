import { BordEvent } from "@bord/contracts"
import { agentKeys, inboxItems, issues, projects, users, webhookDeliveries, webhooks, type UserRow } from "@bord/db"
import { eq, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { deliverDue } from "../../worker/src/webhooks.ts"
import { recordEvent } from "../src/services/derived-state.ts"
import { eventStream, headCursor } from "../src/services/events.ts"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let ronin: UserRow
let alice: UserRow
let bob: UserRow
let claudeKey: string

async function boardPost(path: string, body: unknown, who: { user?: UserRow; key?: string }) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (who.user) headers["x-bord-user"] = who.user.id
  if (who.key) headers.authorization = `Bearer ${who.key}`
  const res = await api.request(`/api/board${path}`, { method: "POST", headers, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as { error?: { code: string; message: string } } }
}

async function readSseEvents(res: Response, count: number, timeoutMs = 1_500) {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const events: BordEvent[] = []
  let buffer = ""
  const deadline = Date.now() + timeoutMs
  try {
    while (events.length < count && Date.now() < deadline) {
      const remaining = Math.max(1, deadline - Date.now())
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>((r) => setTimeout(() => r({ done: true, value: undefined }), remaining)),
      ])
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let end: number
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        for (const line of buffer.slice(0, end).split("\n")) {
          if (line.startsWith("data: ")) events.push(BordEvent.parse(JSON.parse(line.slice(6))))
        }
        buffer = buffer.slice(end + 2)
      }
    }
  } finally {
    await reader.cancel()
  }
  return events
}

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  bob = await api.user("bob")
  claudeKey = await api.agentKey(ronin, "sec-claude")
  await api.as(ronin).projects.create({ key: "SEC", name: "Security" })
  await api.as(ronin).projects.create({ key: "SECX", name: "Security Other" })
  await api.as(ronin).projects.create({ key: "SECA", name: "Security Approval", requireAgentTaskApproval: true })
})

afterAll(async () => {
  await api?.db.delete(projects).where(inArray(projects.key, ["SEC", "SECX", "SECA", "SECAR"]))
  await api?.db
    .delete(agentKeys)
    .where(inArray(agentKeys.name, ["sec-claude", "sec-inbox-bot", "sse-alice-bot", "sse-bob-bot", "RaceKey", "racekey", "RACEKEY"]))
  await api?.db.delete(users).where(inArray(users.username, ["sec-charlie", "sec-dead-owner"]))
  await api?.stop()
})

describe("/api/board security bypasses", () => {
  it("blocks agent approval-gate bypass on /tasks/:id/unblock", async () => {
    const issue = await api.as(alice).issues.create({ project: "SECA", title: "Needs approval" })
    const { task } = await api.asAgent(claudeKey).tasks.create(issue.key, { text: "Sensitive change" })
    expect(task.awaitingApproval).toBe(true)

    const bypass = await boardPost(`/tasks/${task.id}/unblock`, {}, { key: claudeKey })
    expect(bypass.status).toBe(403)
    expect(bypass.body.error?.message).toContain("approval")

    // URL-encoded id doesn't bypass the check either.
    const encodedId = [...task.id].map((ch) => `%${ch.charCodeAt(0).toString(16)}`).join("")
    const encodedBypass = await boardPost(`/tasks/${encodedId}/unblock`, {}, { key: claudeKey })
    expect(encodedBypass.status).toBe(403)

    // Task is still blocked awaiting approval until a person approves it.
    expect((await api.as(alice).tasks.get(task.id)).awaitingApproval).toBe(true)
    const approved = await boardPost(`/tasks/${task.id}/unblock`, {}, { user: alice })
    expect(approved.status).toBe(200)
    expect((await api.as(alice).tasks.get(task.id)).awaitingApproval).toBe(false)
  })

  it("blocks agent empty-result complete bypass and agent cancel bypass", async () => {
    const issue = await api.as(alice).issues.create({ project: "SEC", title: "Task rules" })
    const { task, claim } = await api.asAgent(claudeKey).tasks.create(issue.key, { text: "Work", claim: true })

    // Agent cannot cancel tasks via /api/board.
    const cancel = await boardPost(`/tasks/${task.id}/cancel`, { reason: "bypass" }, { key: claudeKey })
    expect(cancel.status).toBe(403)
    expect(cancel.body.error?.message).toContain("cancel")

    // Agent cannot complete a task with missing or blank result.
    const noResult = await boardPost(
      `/tasks/${task.id}/complete`,
      { epoch: claim!.epoch, token: claim!.token },
      { key: claudeKey }
    )
    expect(noResult.status).toBe(400)
    expect(noResult.body.error?.message).toContain("result")

    const blankResult = await boardPost(
      `/tasks/${task.id}/complete`,
      { epoch: claim!.epoch, token: claim!.token, result: "   " },
      { key: claudeKey }
    )
    expect(blankResult.status).toBe(400)

    // Non-empty result succeeds.
    const ok = await boardPost(
      `/tasks/${task.id}/complete`,
      { epoch: claim!.epoch, token: claim!.token, result: "done and verified" },
      { key: claudeKey }
    )
    expect(ok.status).toBe(200)

    // A person can still cancel a task.
    const second = await api.as(alice).tasks.create(issue.key, { text: "Cancelable" })
    expect((await boardPost(`/tasks/${second.task.id}/cancel`, { reason: "obsolete" }, { user: alice })).status).toBe(200)
  })

  it("refuses /tasks/batch items that set re", async () => {
    const issue = await api.as(alice).issues.create({ project: "SEC", title: "Batch re" })
    const res = await boardPost(
      "/tasks/batch",
      { channel: "projects/sec", tasks: [{ re: issue.boardThreadId, text: "hijack" }] },
      { key: claudeKey }
    )
    expect(res.status).toBe(403)
  })

  it("restricts POST /channels to admins only", async () => {
    expect((await boardPost("/channels", { path: "rogue/member" }, { user: alice })).status).toBe(403)
    expect((await boardPost("/channels", { path: "rogue/agent" }, { key: claudeKey })).status).toBe(403)
    expect((await boardPost("/channels", { path: "admin/allowed" }, { user: ronin })).status).toBeLessThan(300)
  })

  it("forbids editing or deleting bord-managed roots, tasks, and audit events while allowing normal comments", async () => {
    const issue = await api.as(alice).issues.create({ project: "SEC", title: "Immutable audit" })
    const { task } = await api.as(alice).tasks.create(issue.key, { text: "Guarded task" })
    await api.as(alice).issues.update(issue.key, { state: "todo" })
    const comment = await api.as(alice).comments.create(issue.key, { body: "Editable comment" })

    // Find the bord.event=issue.updated reply id from the board thread.
    const threadRes = await api.request(`/api/board/messages/${issue.boardThreadId}`, {
      headers: { "x-bord-user": alice.id },
    })
    const thread = (await threadRes.json()) as { replies: { id: string; labels: Record<string, string> }[] }
    const auditEvent = thread.replies.find((m) => m.labels["bord.event"] === "issue.updated")
    expect(auditEvent?.id).toBeTruthy()

    // Issue root, task root, and audit event reply cannot be edited or deleted directly.
    for (const id of [issue.boardThreadId!, task.id, auditEvent!.id]) {
      const edit = await boardPost(`/messages/${id}/edit`, { text: "tampered" }, { user: alice })
      expect(edit.status).toBe(403)
      expect(edit.body.error?.message).toContain("bord-managed")

      const del = await boardPost(`/messages/${id}/delete`, {}, { user: alice })
      expect(del.status).toBe(403)
      expect(del.body.error?.message).toContain("bord-managed")
    }

    // Ordinary comment (no bord.* labels) can still be edited and deleted by its author.
    expect((await boardPost(`/messages/${comment.id}/edit`, { text: "Updated comment" }, { user: alice })).status).toBe(200)
    expect((await boardPost(`/messages/${comment.id}/delete`, {}, { user: alice })).status).toBe(200)
  })
})

describe("project-scoped agent inbox isolation", () => {
  it("lists and marks read only inbox items belonging to the agent's scoped project", async () => {
    const sec = await api.as(ronin).projects.get("SEC")
    const secIssue = await api.as(ronin).issues.create({ project: "SEC", title: "In scope" })
    const otherIssue = await api.as(ronin).issues.create({ project: "SECX", title: "Out of scope" })
    const [inScopeItem, outOfScopeItem] = await api.db
      .insert(inboxItems)
      .values([
        { userId: alice.id, kind: "assigned", issueId: secIssue.id, summary: "in scope" },
        { userId: alice.id, kind: "assigned", issueId: otherIssue.id, summary: "out of scope" },
      ])
      .returning()

    const scopedKey = await api.agentKey(alice, "sec-inbox-bot", sec.id)
    const agent = api.asAgent(scopedKey)

    const listed = await agent.inbox.list()
    expect(listed.items.map((i) => i.id)).toContain(inScopeItem!.id)
    expect(listed.items.map((i) => i.id)).not.toContain(outOfScopeItem!.id)

    // Trying to mark an out-of-scope item by id updates nothing.
    expect(await agent.inbox.markRead({ ids: [outOfScopeItem!.id] })).toEqual({ updated: 0 })
    const [stillUnread] = await api.db.select().from(inboxItems).where(eq(inboxItems.id, outOfScopeItem!.id))
    expect(stillUnread!.readAt).toBeNull()

    // Mark-all only updates items inside the agent's project scope.
    const markAll = await agent.inbox.markRead({})
    expect(markAll.updated).toBeGreaterThanOrEqual(1)
    const [inRow] = await api.db.select().from(inboxItems).where(eq(inboxItems.id, inScopeItem!.id))
    const [outRow] = await api.db.select().from(inboxItems).where(eq(inboxItems.id, outOfScopeItem!.id))
    expect(inRow!.readAt).not.toBeNull()
    expect(outRow!.readAt).toBeNull()
  })
})

describe("SSE /api/v1/events admin and owner filtering", () => {
  it("restricts webhook.changed to admins and agent_key.changed to admins or the key's owner", async () => {
    const start = await headCursor(api.db)
    const hook = await api.as(ronin).webhooks.create({ url: "https://hooks.example.com/sse-test" })
    const aliceKey = await api.as(alice).agentKeys.create({ name: "sse-alice-bot" })
    await api.as(alice).agentKeys.revoke(aliceKey.id)
    const bobKey = await api.as(bob).agentKeys.create({ name: "sse-bob-bot" })
    await recordEvent(api.db, { type: "inbox.changed", actor: null, userId: alice.id })
    await api.as(alice).issues.create({ project: "SEC", title: "SSE marker" })

    const sse = (headers: Record<string, string>) =>
      api.request(`/api/v1/events?after=${start}`, { headers: { accept: "text/event-stream", ...headers } })

    const adminEvents = await readSseEvents(await sse({ "x-bord-user": ronin.id }), 5, 1_000)
    expect(adminEvents.some((e) => e.type === "webhook.changed" && e.data?.webhookId === hook.id)).toBe(true)
    const adminKeyIds = adminEvents.filter((e) => e.type === "agent_key.changed").map((e) => e.data?.agentKeyId)
    expect(adminKeyIds).toContain(aliceKey.id)
    expect(adminKeyIds).toContain(bobKey.id)
    // Admin still does not see someone else's inbox.changed.
    expect(adminEvents.some((e) => e.type === "inbox.changed" && e.userId === alice.id)).toBe(false)

    const aliceEvents = await readSseEvents(await sse({ "x-bord-user": alice.id }), 5, 1_000)
    expect(aliceEvents.some((e) => e.type === "webhook.changed")).toBe(false)
    const aliceKeyIds = aliceEvents.filter((e) => e.type === "agent_key.changed").map((e) => e.data?.agentKeyId)
    expect(aliceKeyIds).toEqual([aliceKey.id, aliceKey.id])
    expect(aliceKeyIds).not.toContain(bobKey.id)

    const bobEvents = await readSseEvents(await sse({ "x-bord-user": bob.id }), 3, 1_000)
    expect(bobEvents.some((e) => e.type === "webhook.changed")).toBe(false)
    expect(bobEvents.filter((e) => e.type === "agent_key.changed").map((e) => e.data?.agentKeyId)).toEqual([bobKey.id])

    const agentEvents = await readSseEvents(await sse({ authorization: `Bearer ${claudeKey}` }), 3, 800)
    expect(agentEvents.some((e) => e.type === "webhook.changed")).toBe(false)
    expect(agentEvents.some((e) => e.type === "agent_key.changed")).toBe(false)
    expect(agentEvents.some((e) => e.type === "inbox.changed")).toBe(false)
    expect(agentEvents.some((e) => e.type === "issue.created")).toBe(true)

    await api.as(ronin).webhooks.delete(hook.id)
  })
})

describe("outgoing webhook SSRF protection", () => {
  it("rejects private, loopback, link-local, metadata, and non-http(s) URLs on create and update", async () => {
    const blocked = [
      "ftp://hooks.example.com/hook",
      "file:///etc/passwd",
      "http://localhost/hook",
      "http://api.localhost/hook",
      "http://printer.local/hook",
      "http://127.0.0.1/hook",
      "http://127.0.0.2:8080/hook",
      "http://10.0.0.1/hook",
      "http://172.16.0.1/hook",
      "http://192.168.1.1/hook",
      "http://169.254.169.254/latest/meta-data/",
      "http://0.0.0.0/hook",
      "http://100.64.0.1/hook",
      "http://[::1]/hook",
      "http://[fc00::1]/hook",
      "http://[fe80::1]/hook",
      "http://[::ffff:127.0.0.1]/hook",
      "http://[::ffff:169.254.169.254]/hook",
    ]
    for (const url of blocked) {
      await expect(api.as(ronin).webhooks.create({ url })).rejects.toMatchObject({ status: 400 })
    }

    const valid = await api.as(ronin).webhooks.create({ url: "https://hooks.example.com/safe" })
    await expect(
      api.as(ronin).webhooks.update(valid.id, { url: "http://169.254.169.254/latest/meta-data/" })
    ).rejects.toMatchObject({ status: 400 })
    await api.as(ronin).webhooks.delete(valid.id)
  })

  it("blocks worker delivery when DNS resolves to a private or metadata IP", async () => {
    const [hook] = await api.db
      .insert(webhooks)
      .values({ url: "https://rebind.example.com/hook", secret: "whsec_test_secret_123456", events: [], active: true })
      .returning()
    const eventId = await recordEvent(api.db, { type: "issue.created", actor: null })
    const [delivery] = await api.db
      .insert(webhookDeliveries)
      .values({ webhookId: hook!.id, eventId, eventType: "issue.created" })
      .returning()

    let called = 0
    const fakeFetch: typeof globalThis.fetch = async () => {
      called++
      return new Response("ok", { status: 200 })
    }

    const result = await deliverDue(api.db, {
      fetch: fakeFetch,
      allowPrivateUrls: false,
      lookup: async () => [{ address: "169.254.169.254" }],
    })
    expect(result).toEqual({ delivered: 0, failed: 1, retried: 0 })
    expect(called).toBe(0)
    const [row] = await api.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, delivery!.id))
    expect(row!.status).toBe("failed")
    expect(row!.lastError).toContain("blocked")

    // When DNS resolves to a public IP, delivery succeeds.
    const eventId2 = await recordEvent(api.db, { type: "issue.created", actor: null })
    await api.db.insert(webhookDeliveries).values({ webhookId: hook!.id, eventId: eventId2, eventType: "issue.created" })

    const okResult = await deliverDue(api.db, {
      fetch: fakeFetch,
      allowPrivateUrls: false,
      lookup: async () => [{ address: "93.184.216.34" }],
    })
    expect(okResult).toEqual({ delivered: 1, failed: 0, retried: 0 })
    expect(called).toBe(1)

    await api.db.delete(webhooks).where(eq(webhooks.id, hook!.id))
  })
})

describe("recordEvent instant SSE wakeup", () => {
  it("wakes SSE subscribers immediately via pg_notify without waiting for pollMs", async () => {
    const start = await headCursor(api.db)
    const controller = new AbortController()
    const res = eventStream(
      api.db,
      { projectIds: null, issueId: null, types: ["inbox.changed"], userId: alice.id, isAdmin: false },
      start,
      { signal: controller.signal, pollMs: 10_000, heartbeatMs: 60_000 }
    )
    const reading = readSseEvents(res, 1, 2_000)
    // Give the LISTEN connection a moment to subscribe, then fire recordEvent.
    await new Promise((r) => setTimeout(r, 80))
    const t0 = Date.now()
    await recordEvent(api.db, { type: "inbox.changed", actor: null, userId: alice.id })
    const events = await reading
    const elapsed = Date.now() - t0
    controller.abort()

    expect(events).toHaveLength(1)
    expect(events[0]!.type).toBe("inbox.changed")
    expect(elapsed).toBeLessThan(1_500)
  })
})

describe("race conditions and archived/deactivated consistency", () => {
  it("returns 409 (never 500) on concurrent duplicate addRelation calls", async () => {
    const a = await api.as(alice).issues.create({ project: "SEC", title: "Rel A" })
    const b = await api.as(alice).issues.create({ project: "SEC", title: "Rel B" })

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => api.as(alice).relations.add(a.key, { type: "blocks", issue: b.key }))
    )
    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(5)
    for (const r of rejected) expect(r.reason).toMatchObject({ status: 409 })
  })

  it("rejects comments and relations on archived issues", async () => {
    const a = await api.as(alice).issues.create({ project: "SEC", title: "Archive target" })
    const b = await api.as(alice).issues.create({ project: "SEC", title: "Active peer" })
    const rel = await api.as(alice).relations.add(a.key, { type: "relates_to", issue: b.key })

    await api.as(alice).issues.archive(a.key)

    await expect(api.as(alice).comments.create(a.key, { body: "nope" })).rejects.toMatchObject({ status: 409 })
    await expect(api.as(alice).relations.add(a.key, { type: "blocks", issue: b.key })).rejects.toMatchObject({ status: 409 })
    await expect(api.as(alice).relations.add(b.key, { type: "blocks", issue: a.key })).rejects.toMatchObject({ status: 409 })
    await expect(api.as(alice).relations.remove(a.key, rel.id)).rejects.toMatchObject({ status: 409 })
  })

  it("rejects assigning issues to deactivated users on create and update", async () => {
    const charlie = await api.user("sec-charlie")
    await api.db.update(users).set({ deactivatedAt: new Date() }).where(eq(users.id, charlie.id))

    await expect(
      api.as(alice).issues.create({ project: "SEC", title: "Bad assignee", assigneeUserId: charlie.id })
    ).rejects.toMatchObject({ status: 400 })

    const issue = await api.as(alice).issues.create({ project: "SEC", title: "Update assignee" })
    await expect(api.as(alice).issues.update(issue.key, { assigneeUserId: charlie.id })).rejects.toMatchObject({ status: 400 })
  })

  it("serializes concurrent agent key creates and rejects deactivated owners or archived projects", async () => {
    const results = await Promise.allSettled(
      ["RaceKey", "racekey", "RACEKEY"].map((name) => api.as(bob).agentKeys.create({ name }))
    )
    const fulfilled = results.filter((r) => r.status === "fulfilled")
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(2)
    for (const r of rejected) expect(r.reason).toMatchObject({ status: 409 })

    const dead = await api.user("sec-dead-owner")
    await api.db.update(users).set({ deactivatedAt: new Date() }).where(eq(users.id, dead.id))
    await expect(api.as(ronin).agentKeys.create({ name: "dead-bot", ownerUserId: dead.id })).rejects.toMatchObject({
      status: 400,
    })

    const archProj = await api.as(ronin).projects.create({ key: "SECAR", name: "Archived Proj" })
    await api.as(ronin).projects.update(archProj.key, { archived: true })
    await expect(api.as(ronin).agentKeys.create({ name: "arch-bot", projectId: archProj.id })).rejects.toMatchObject({
      status: 409,
    })
  })

  it("returns 409 from moveIssue when the neighbour is deleted concurrently", async () => {
    const sec = await api.as(ronin).projects.get("SEC")
    const a = await api.as(alice).issues.create({ project: "SEC", title: "Move A" })
    const b = await api.as(alice).issues.create({ project: "SEC", title: "Move B" })

    // Hold the project row lock so moveIssue completes its pre-checks, then waits on the lock.
    let releaseLock!: () => void
    let lockHeld!: () => void
    const lockPromise = new Promise<void>((r) => (lockHeld = r))
    const txDone = api.db.transaction(async (tx) => {
      await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, sec.id)).for("update")
      lockHeld()
      await new Promise<void>((r) => (releaseLock = r))
      await tx.delete(issues).where(eq(issues.id, b.id))
    })
    await lockPromise

    const moving = api.as(alice).issues.move(a.key, { after: b.key })
    // Give moveIssue a moment to pass findIssue and block on the project lock.
    await new Promise((r) => setTimeout(r, 80))
    releaseLock()
    await txDone

    await expect(moving).rejects.toMatchObject({ status: 409 })
  })

  it("returns 409 from moveIssue when the issue is archived concurrently", async () => {
    const sec = await api.as(ronin).projects.get("SEC")
    const a = await api.as(alice).issues.create({ project: "SEC", title: "Move Arch A" })
    const b = await api.as(alice).issues.create({ project: "SEC", title: "Move Arch B" })

    let releaseLock!: () => void
    let lockHeld!: () => void
    const lockPromise = new Promise<void>((r) => (lockHeld = r))
    const txDone = api.db.transaction(async (tx) => {
      await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, sec.id)).for("update")
      lockHeld()
      await new Promise<void>((r) => (releaseLock = r))
      await tx.update(issues).set({ archivedAt: new Date() }).where(eq(issues.id, a.id))
    })
    await lockPromise

    const moving = api.as(alice).issues.move(a.key, { after: b.key })
    await new Promise((r) => setTimeout(r, 80))
    releaseLock()
    await txDone

    await expect(moving).rejects.toMatchObject({ status: 409 })
  })
})
