import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { eventLog, inboxItems, issues, projects, users, webhookDeliveries, workerCursors } from "@bord/db"
import { and, eq, gt, inArray } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { sweepLapsedLeases } from "../../worker/src/reconcile.ts"
import { SIGNATURE_HEADER, verifySignature } from "../../worker/src/webhooks.ts"
import { createWorker, type Worker } from "../../worker/src/worker.ts"
import { recordEvent } from "../src/services/derived-state.ts"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
let worker: Worker
let ronin: Awaited<ReturnType<TestApi["user"]>>
let alice: Awaited<ReturnType<TestApi["user"]>>
let bob: Awaited<ReturnType<TestApi["user"]>>
let claudeKey: string

beforeAll(async () => {
  api = await startApi()
  ronin = await api.user("ronin", "admin")
  alice = await api.user("alice")
  bob = await api.user("bob")
  claudeKey = await api.agentKey(ronin, "claude")
  await api.as(ronin).projects.create({ key: "WRK", name: "Worker" })
  await api.db.delete(workerCursors)
  worker = createWorker({ db: api.db, team: api.board.team }, { boardSettleMs: 0, webhooks: { backoffMs: [0, 0], allowPrivateUrls: true } })
  await worker.start()
})

afterAll(async () => {
  // The test database is shared by every file: leave no issues (or their inbox items) behind.
  await api?.db.delete(projects).where(inArray(projects.key, ["WRK", "WRKA"]))
  await api?.db.delete(users).where(inArray(users.username, ["wrkdeact"]))
  await api?.stop()
})

const agent = () => api.asAgent(claudeKey)

async function inbox(userId: string, issueId: string) {
  const rows = await api.db
    .select()
    .from(inboxItems)
    .where(and(eq(inboxItems.userId, userId), eq(inboxItems.issueId, issueId)))
    .orderBy(inboxItems.createdAt)
  return rows.map((r) => ({ kind: r.kind, summary: r.summary }))
}

describe("inbox fan-out", () => {
  it("assigned: to the new assignee, never for assigning yourself", async () => {
    const issue = await api.as(ronin).issues.create({ project: "WRK", title: "For alice", assigneeUserId: alice.id })
    const own = await api.as(bob).issues.create({ project: "WRK", title: "Mine", assigneeUserId: bob.id })
    await recordEvent(api.db, {
      type: "issue.updated",
      actor: { kind: "user", user: alice },
      projectId: issue.projectId,
      issueId: issue.id,
      data: { changes: { assigneeUserId: { from: alice.id, to: bob.id } } },
    })
    await worker.processEvents()
    expect(await inbox(alice.id, issue.id)).toEqual([{ kind: "assigned", summary: "ronin assigned you" }])
    expect(await inbox(bob.id, issue.id)).toEqual([{ kind: "assigned", summary: "alice assigned you" }])
    expect(await inbox(bob.id, own.id)).toEqual([])

    // Each event is handled once, and each recipient gets inbox.changed.
    expect(await worker.processEvents()).toBeGreaterThanOrEqual(0)
    expect(await inbox(alice.id, issue.id)).toHaveLength(1)
    const changed = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.type, "inbox.changed"), eq(eventLog.issueId, issue.id)))
    expect(changed.map((e) => e.userId).sort()).toEqual([alice.id, bob.id].sort())
  })

  it("mentioned and commented from comment.created", async () => {
    const issue = await api.as(bob).issues.create({ project: "WRK", title: "Talk", assigneeUserId: alice.id })
    await worker.processEvents()
    await recordEvent(api.db, {
      type: "comment.created",
      actor: { kind: "user", user: alice },
      projectId: issue.projectId,
      issueId: issue.id,
      messageId: "1",
      data: { mentions: [ronin.id] },
    })
    await worker.processEvents()
    expect(await inbox(ronin.id, issue.id)).toEqual([{ kind: "mentioned", summary: "alice mentioned you" }])
    expect(await inbox(bob.id, issue.id)).toEqual([{ kind: "commented", summary: "alice commented" }])
    expect(await inbox(alice.id, issue.id)).toEqual([{ kind: "assigned", summary: "bob assigned you" }])
  })

  it("derived state changes and needs input reach the assignee and creator", async () => {
    const issue = await api.as(bob).issues.create({ project: "WRK", title: "Agent work", state: "todo", assigneeUserId: alice.id })
    await worker.processEvents()
    const { task, claim } = await agent().tasks.create(issue.id, { text: "do it", claim: true })
    await agent().tasks.block(task.id, { question: "Which region?", epoch: claim!.epoch, token: claim!.token })
    await worker.processEvents()

    const summary = "Moved from todo to in_progress by its tasks"
    expect(await inbox(alice.id, issue.id)).toEqual([
      { kind: "assigned", summary: "bob assigned you" },
      { kind: "state_changed", summary },
      { kind: "needs_input", summary: "a task asks: Which region?" },
    ])
    expect(await inbox(bob.id, issue.id)).toEqual([{ kind: "state_changed", summary }])

    await api.as(alice).tasks.unblock(task.id, { answer: "eu-west-1" })
    const again = await api.as(alice).tasks.claim(task.id)
    await api.as(alice).tasks.complete(task.id, { epoch: again.epoch, token: again.token, result: "deployed" })
    await worker.processEvents()
    const kinds = (await inbox(bob.id, issue.id)).map((i) => i.kind)
    expect(kinds).toEqual(["state_changed", "state_changed"])
    // alice completed it herself: no task_completed for her; the state change still comes.
    expect((await inbox(alice.id, issue.id)).map((i) => i.kind)).toEqual([
      "assigned",
      "state_changed",
      "needs_input",
      "state_changed",
    ])
  })

  it("needs input goes to the creator when nobody is assigned; task outcomes to the owner", async () => {
    const issue = await api.as(bob).issues.create({ project: "WRK", title: "Unassigned" })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "q", claim: true })
    await agent().tasks.block(task.id, { question: "Ok?", epoch: claim!.epoch, token: claim!.token })
    const other = (await agent().tasks.create(issue.id, { text: "r", claim: true }))
    await agent().tasks.fail(other.task.id, { epoch: other.claim!.epoch, token: other.claim!.token, reason: "nope" })
    await worker.processEvents()
    expect((await inbox(bob.id, issue.id)).map((i) => i.kind)).toEqual(["state_changed", "needs_input", "task_failed"])
  })

  it("answering the question marks its needs_input item read", async () => {
    const issue = await api.as(bob).issues.create({ project: "WRK", title: "Question answered" })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "q", claim: true })
    await agent().tasks.block(task.id, { question: "Which one?", epoch: claim!.epoch, token: claim!.token })
    await worker.processEvents()
    const unread = async () =>
      (await api.db.select().from(inboxItems).where(and(eq(inboxItems.issueId, issue.id), eq(inboxItems.kind, "needs_input"))))
        .filter((r) => r.readAt === null)
    expect(await unread()).toHaveLength(1)
    await api.as(bob).tasks.unblock(task.id, { answer: "The first one" })
    await worker.processEvents()
    expect(await unread()).toHaveLength(0)
  })

  it("approval-gated agent task emits a needs_input inbox item to the issue owner", async () => {
    await api.as(ronin).projects.create({
      key: "WRKA",
      name: "Worker approval",
      requireAgentTaskApproval: true,
    })
    const issue = await api.as(bob).issues.create({
      project: "WRKA",
      title: "Gated work",
      assigneeUserId: alice.id,
    })
    await worker.processEvents()

    const created = await agent().tasks.create(issue.id, { text: "Proposed agent step" })
    expect(created.task.awaitingApproval).toBe(true)

    await worker.processEvents()
    expect(await inbox(alice.id, issue.id)).toContainEqual({
      kind: "needs_input",
      summary: "claude via ronin created a task awaiting approval",
    })
  })

  it("skips inbox items for deactivated users", async () => {
    const deact = await api.user("wrkdeact")
    const issue = await api.as(bob).issues.create({
      project: "WRK",
      title: "Deactivated recipient",
      assigneeUserId: deact.id,
    })
    await worker.processEvents()
    expect(await inbox(deact.id, issue.id)).toHaveLength(1)

    await api.db.update(users).set({ deactivatedAt: new Date() }).where(eq(users.id, deact.id))

    await recordEvent(api.db, {
      type: "comment.created",
      actor: { kind: "user", user: alice },
      projectId: issue.projectId,
      issueId: issue.id,
      messageId: "2",
      data: { mentions: [deact.id] },
    })
    await worker.processEvents()
    expect(await inbox(deact.id, issue.id)).toHaveLength(1)
  })
})

type Received = { headers: IncomingMessage["headers"]; body: string }

async function hookServer(answers: number[]) {
  const received: Received[] = []
  const server: Server = createServer((req, res) => {
    let body = ""
    req.on("data", (c: Buffer) => (body += c.toString()))
    req.on("end", () => {
      received.push({ headers: req.headers, body })
      res.statusCode = answers.length > 1 ? answers.shift()! : (answers[0] ?? 200)
      res.end("ok")
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`
  return { url, received, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

describe("webhook delivery", () => {
  let prevAllowPrivate: string | undefined
  beforeAll(() => {
    prevAllowPrivate = process.env.BORD_WEBHOOK_ALLOW_PRIVATE
    process.env.BORD_WEBHOOK_ALLOW_PRIVATE = "true"
  })
  afterAll(() => {
    if (prevAllowPrivate === undefined) delete process.env.BORD_WEBHOOK_ALLOW_PRIVATE
    else process.env.BORD_WEBHOOK_ALLOW_PRIVATE = prevAllowPrivate
  })
  beforeEach(async () => {
    // Start each case with no other webhooks active.
    for (const hook of (await api.as(ronin).webhooks.list()).items) await api.as(ronin).webhooks.delete(hook.id)
    await worker.processEvents()
  })

  it("POSTs the event, signed with HMAC-SHA256 of the body", async () => {
    const server = await hookServer([200])
    try {
      const hook = await api.as(ronin).webhooks.create({ url: server.url, events: ["issue.created"] })
      const issue = await api.as(alice).issues.create({ project: "WRK", title: "Hooked" })
      await worker.processEvents()
      expect(await worker.deliverWebhooks()).toEqual({ delivered: 1, failed: 0, retried: 0 })

      expect(server.received).toHaveLength(1)
      const [{ headers, body }] = server.received as [Received]
      expect(verifySignature(hook.secret, body, headers[SIGNATURE_HEADER] as string)).toBe(true)
      expect(verifySignature("wrong-secret-0000", body, headers[SIGNATURE_HEADER] as string)).toBe(false)
      expect(headers["x-bord-event"]).toBe("issue.created")
      expect(JSON.parse(body)).toMatchObject({
        type: "issue.created",
        issueId: issue.id,
        actor: { kind: "user", username: "alice" },
      })
      const [delivery] = await api.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.webhookId, hook.id))
      expect(delivery).toMatchObject({ status: "delivered", attempts: 1, responseStatus: 200 })
      expect(await worker.deliverWebhooks()).toEqual({ delivered: 0, failed: 0, retried: 0 })
    } finally {
      await server.close()
    }
  })

  it("retries with backoff, then gives up; skips inactive hooks and private events", async () => {
    const flaky = await hookServer([500, 200])
    const dead = await hookServer([503])
    try {
      const a = await api.as(ronin).webhooks.create({ url: flaky.url, events: ["issue.created"] })
      const b = await api.as(ronin).webhooks.create({ url: dead.url, events: ["issue.created"] })
      await api.as(ronin).webhooks.create({ url: dead.url, events: [], active: false })
      await api.as(alice).issues.create({ project: "WRK", title: "Retry me" })
      await recordEvent(api.db, { type: "inbox.changed", actor: null, userId: alice.id })
      await worker.processEvents()

      expect(await worker.deliverWebhooks()).toEqual({ delivered: 0, failed: 0, retried: 2 })
      expect(await worker.deliverWebhooks()).toEqual({ delivered: 1, failed: 0, retried: 1 })
      expect(await worker.deliverWebhooks()).toEqual({ delivered: 0, failed: 1, retried: 0 })

      const rows = await api.db.select().from(webhookDeliveries).where(gt(webhookDeliveries.attempts, 0))
      expect(rows.find((r) => r.webhookId === a.id)).toMatchObject({ status: "delivered", attempts: 2 })
      expect(rows.find((r) => r.webhookId === b.id)).toMatchObject({
        status: "failed",
        attempts: 3,
        responseStatus: 503,
        lastError: "answered 503",
      })
      expect(flaky.received.map((r) => r.headers["x-bord-attempt"])).toEqual(["1", "2"])
      expect(dead.received.every((r) => r.headers["x-bord-event"] === "issue.created")).toBe(true)
    } finally {
      await flaky.close()
      await dead.close()
    }
  })
})

describe("board watcher", () => {
  it("derives state for task changes made on board directly, and skips the api's own", async () => {
    const issue = await api.as(alice).issues.create({ project: "WRK", title: "Raw board", state: "todo" })
    const { task } = await api.as(alice).tasks.create(issue.id, { text: "claimed via vb" })
    await worker.watchBoard()

    const res = await api.request(`/api/board/tasks/${task.id}/claim`, {
      method: "POST",
      headers: { "x-bord-user": bob.id, "content-type": "application/json" },
      body: "{}",
    })
    expect(res.status).toBe(200)
    const [before] = await api.db.select().from(issues).where(eq(issues.id, issue.id))
    expect(before!.state).toBe("todo")

    expect(await worker.watchBoard()).toBe(1)
    const [after] = await api.db.select().from(issues).where(eq(issues.id, issue.id))
    expect(after!.state).toBe("in_progress")
    const changed = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.type, "task.changed"), eq(eventLog.messageId, task.id)))
      .orderBy(eventLog.id)
    expect(changed.map((e) => [(e.data as { boardEvent: string }).boardEvent, e.actorUserId])).toEqual([
      ["task.created", alice.id],
      ["task.claimed", bob.id],
    ])

    // The api's own operations are already recorded: nothing to do.
    const other = await api.as(alice).tasks.create(issue.id, { text: "via api", claim: true })
    await api.as(alice).tasks.complete(other.task.id, { epoch: other.claim!.epoch, token: other.claim!.token, result: "ok" })
    expect(await worker.watchBoard()).toBe(0)
    expect(await worker.watchBoard()).toBe(0)
  })
})

describe("timer reconcile", () => {
  it("reports each lapsed lease once", async () => {
    const issue = await api.as(alice).issues.create({ project: "WRK", title: "Lapsing" })
    const { task } = await api.as(alice).tasks.create(issue.id, { text: "slow", claim: true, lease: 60 })
    const later = Date.now() + 2 * 3_600_000
    expect(await sweepLapsedLeases({ db: api.db, team: api.board.team })).toBe(0)
    expect(await sweepLapsedLeases({ db: api.db, team: api.board.team }, later)).toBeGreaterThanOrEqual(1)
    expect(await sweepLapsedLeases({ db: api.db, team: api.board.team }, later)).toBe(0)
    const [lapsed] = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.messageId, task.id), eq(eventLog.type, "task.changed")))
      .orderBy(eventLog.id)
      .offset(1)
    expect(lapsed!.data).toMatchObject({ taskState: "ready", boardEvent: "lease.lapsed" })
  })
})
