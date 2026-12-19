import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { eventLog, inboxItems, projects, tasks, users, webhookDeliveries, workerCursors } from "@bord/db"
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { writeCursor } from "../../worker/src/cursors.ts"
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
  worker = createWorker({ db: api.db }, { webhooks: { backoffMs: [0, 0], allowPrivateUrls: true } })
  await worker.start()
})

afterAll(async () => {
  // The test database is shared by every file: leave no issues (or their inbox items) behind.
  await api?.db.delete(projects).where(inArray(projects.key, ["WRK", "WRKA", "WRKN"]))
  await api?.db.delete(users).where(inArray(users.username, ["wrkdeact"]))
  await api?.stop()
})

const agent = () => api.asAgent(claudeKey)

const webhookOptions = { backoffMs: [0, 0], allowPrivateUrls: true }

async function inbox(userId: string, issueId: string) {
  const rows = await api.db
    .select()
    .from(inboxItems)
    .where(and(eq(inboxItems.userId, userId), eq(inboxItems.issueId, issueId)))
    .orderBy(asc(inboxItems.createdAt), asc(inboxItems.sourceEventId), asc(inboxItems.id))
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

  it("notifies the originally assigned person even if reassigned before processing", async () => {
    const issue = await api
      .as(ronin)
      .issues.create({ project: "WRK", title: "Reassign race", assigneeUserId: alice.id })
    await api.as(ronin).issues.update(issue.key, { assigneeUserId: bob.id })
    await worker.processEvents()
    expect(await inbox(alice.id, issue.id)).toEqual([{ kind: "assigned", summary: "ronin assigned you" }])
    expect(await inbox(bob.id, issue.id)).toEqual([{ kind: "assigned", summary: "ronin assigned you" }])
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
    const issue = await api
      .as(bob)
      .issues.create({ project: "WRK", title: "Agent work", state: "todo", assigneeUserId: alice.id })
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
    expect(kinds).toEqual(["state_changed", "commented", "state_changed"])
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
    const other = await agent().tasks.create(issue.id, { text: "r", claim: true })
    await agent().tasks.fail(other.task.id, { epoch: other.claim!.epoch, token: other.claim!.token, reason: "nope" })
    await worker.processEvents()
    expect((await inbox(bob.id, issue.id)).map((i) => i.kind)).toEqual(["state_changed", "needs_input", "task_failed"])
    const feed = await api.as(bob).inbox.list()
    expect(feed.items.filter(item => item.issueId === issue.id).map(item => item.kind)).toEqual([
      "task_failed", "needs_input", "state_changed",
    ])
  })

  it("answering the question marks its needs_input item read", async () => {
    const issue = await api.as(bob).issues.create({ project: "WRK", title: "Question answered" })
    const { task, claim } = await agent().tasks.create(issue.id, { text: "q", claim: true })
    await agent().tasks.block(task.id, { question: "Which one?", epoch: claim!.epoch, token: claim!.token })
    await worker.processEvents()
    const unread = async () =>
      (
        await api.db
          .select()
          .from(inboxItems)
          .where(and(eq(inboxItems.issueId, issue.id), eq(inboxItems.kind, "needs_input")))
      ).filter((r) => r.readAt === null)
    expect(await unread()).toHaveLength(1)
    expect(await unread()).toMatchObject([{ taskId: task.id, requestKind: "question" }])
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
    const [item] = await api.db
      .select()
      .from(inboxItems)
      .where(and(eq(inboxItems.issueId, issue.id), eq(inboxItems.kind, "needs_input")))
    expect(item).toMatchObject({ taskId: created.task.id, requestKind: "approval" })
  })

  it("resolves only the corresponding approval or question notice", async () => {
    await api.as(ronin).projects.create({
      key: "WRKN",
      name: "Worker notifications",
      requireAgentTaskApproval: true,
    })
    const issue = await api.as(bob).issues.create({
      project: "WRKN",
      title: "Two approvals and a question",
      assigneeUserId: alice.id,
    })
    await worker.processEvents()

    const approvalA = (await agent().tasks.create(issue.id, { text: "approval A" })).task
    const approvalB = (await agent().tasks.create(issue.id, { text: "approval B" })).task
    const question = await api.as(ronin).tasks.create(issue.id, { text: "question", claim: true })
    await api.as(ronin).tasks.block(question.task.id, {
      question: "Which one?",
      epoch: question.claim!.epoch,
      token: question.claim!.token,
    })
    await worker.processEvents()

    const rows = async () =>
      api.db
        .select()
        .from(inboxItems)
        .where(and(eq(inboxItems.issueId, issue.id), eq(inboxItems.kind, "needs_input")))
    const byTask = async () => new Map((await rows()).map((r) => [r.taskId, r]))
    let items = await byTask()
    expect(items.size).toBe(3)
    expect(items.get(approvalA.id)).toMatchObject({ requestKind: "approval", readAt: null })
    expect(items.get(approvalB.id)).toMatchObject({ requestKind: "approval", readAt: null })
    expect(items.get(question.task.id)).toMatchObject({ requestKind: "question", readAt: null })

    const second = await api.as(ronin).tasks.create(issue.id, { text: "second question" })
    await api.as(ronin).tasks.block(second.task.id, { question: "And the second?" })
    await api.as(bob).tasks.unblock(question.task.id, { answer: "The first one" })
    await worker.processEvents()
    items = await byTask()
    expect(items.get(question.task.id)!.readAt).not.toBeNull()
    expect(items.get(second.task.id)).toMatchObject({ requestKind: "question", readAt: null })
    expect(items.get(approvalA.id)!.readAt).toBeNull()
    expect(items.get(approvalB.id)!.readAt).toBeNull()

    await api.as(bob).tasks.approve(approvalA.id)
    await worker.processEvents()
    items = await byTask()
    expect(items.get(approvalA.id)!.readAt).not.toBeNull()
    expect(items.get(approvalB.id)!.readAt).toBeNull()
    expect(items.get(question.task.id)!.readAt).not.toBeNull()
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

describe("concurrent workers", () => {
  it("locks consumer cursors, emits one item per recipient, and keeps cursors monotonic", async () => {
    for (let pass = 0; pass < 50; pass++) {
      if ((await worker.processEvents()) === 0) break
    }
    const first = createWorker({ db: api.db }, { webhooks: webhookOptions, batchSize: 1 })
    const second = createWorker({ db: api.db }, { webhooks: webhookOptions, batchSize: 1 })

    const issue = await api.as(ronin).issues.create({ project: "WRK", title: "Parallel", assigneeUserId: alice.id })
    for (let i = 0; i < 4; i++) await api.as(bob).comments.create(issue.key, { body: `race ${i}` })

    const [before] = await api.db.select().from(workerCursors).where(eq(workerCursors.name, "inbox"))
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? first : second).processEvents()))
    // Drain any events the workers themselves appended (inbox.changed).
    for (let pass = 0; pass < 50; pass++) {
      if ((await worker.processEvents()) === 0) break
    }

    const rows = await api.db
      .select()
      .from(inboxItems)
      .where(and(eq(inboxItems.issueId, issue.id), eq(inboxItems.userId, alice.id)))
    expect(rows.map((r) => r.kind).sort()).toEqual(["assigned", "commented", "commented", "commented", "commented"])
    expect(new Set(rows.map((r) => r.sourceEventId)).size).toBe(rows.length)
    expect(rows.every((r) => r.sourceEventId !== null)).toBe(true)

    const [after] = await api.db.select().from(workerCursors).where(eq(workerCursors.name, "inbox"))
    expect(Number(after!.position)).toBeGreaterThanOrEqual(Number(before?.position ?? 0))
    // An older position cannot move the cursor backward.
    await writeCursor(api.db, "inbox", "0")
    const [unchanged] = await api.db.select().from(workerCursors).where(eq(workerCursors.name, "inbox"))
    expect(unchanged!.position).toBe(after!.position)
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

describe("lease expiry", () => {
  it("expires each lapsed lease once through expireLeases", async () => {
    const issue = await api.as(alice).issues.create({ project: "WRK", title: "Lapsing" })
    const { task } = await api.as(alice).tasks.create(issue.id, { text: "slow", claim: true, lease: 60 })
    expect(await worker.reconcile()).toBe(0)
    await api.db
      .update(tasks)
      .set({ claimUntil: sql`now() - interval '1 second'` })
      .where(eq(tasks.id, task.id))
    expect(await worker.reconcile()).toBeGreaterThanOrEqual(1)
    expect(await worker.reconcile()).toBe(0)
    const [row] = await api.db.select().from(tasks).where(eq(tasks.id, task.id))
    expect(row).toMatchObject({ state: "ready", claimActor: null, claimUntil: null, tokenHash: null })
    const lapsed = await api.db
      .select()
      .from(eventLog)
      .where(and(eq(eventLog.messageId, task.id), eq(eventLog.type, "task.changed")))
      .orderBy(asc(eventLog.id))
    expect(lapsed.at(-1)!.data).toMatchObject({ taskState: "ready", boardEvent: "lease.lapsed" })
  })
})
