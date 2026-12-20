import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import {
  eventLog,
  inboxItems,
  projects,
  tasks,
  users,
  webhookDeliveries,
  webhooks,
} from "@bord/db"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { deliverDue } from "../../../worker/src/webhooks.ts"
import { createWorker } from "../../../worker/src/worker.ts"
import type { TestApi } from "../harness.ts"

const PUBLICATION_LOCK_KEY = 1651470948
const PUBLICATION_LOCK_SUBKEY = 1
const CLAIM_ISSUES = 10
const TASKS_PER_ISSUE = 2
const AGENT_COUNT = 3
const INBOX_BATCH_SIZE = 3
const RECOVERY_BATCH_SIZE = 2
const INBOX_ISSUES = 12
const SLOW_HOOKS = 8
const FAST_HOOKS = 2
const STEP_TIMEOUT_MS = 60_000

type AgentClient = ReturnType<TestApi["asAgent"]>
type ClaimResponse = Awaited<ReturnType<AgentClient["tasks"]["claim"]>>

const round = (value: number, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits

function percentile(sorted: number[], p: number): number {
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}

function summarizeLatencies(samples: number[]) {
  assert.ok(samples.length > 0, "expected latency samples")
  for (const sample of samples) assert.ok(Number.isFinite(sample) && sample >= 0)
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: sorted.length,
    minMs: round(sorted[0]!),
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    maxMs: round(sorted[sorted.length - 1]!),
  }
}

function delay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

async function within<T>(promise: Promise<T>, label: string, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms: ${label}`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function statusOf(error: unknown): number | undefined {
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status
    if (typeof status === "number") return status
  }
  return undefined
}

function errorText(error: unknown, seen = new Set<unknown>()): string {
  if (error === null || error === undefined || seen.has(error)) return ""
  seen.add(error)
  if (error instanceof Error) {
    const cause = (error as Error & { cause?: unknown }).cause
    return `${error.message}${cause !== undefined ? ` ${errorText(cause, seen)}` : ""}`
  }
  if (typeof error === "object") {
    const maybe = error as { message?: unknown; cause?: unknown }
    const message = typeof maybe.message === "string" ? maybe.message : ""
    return `${message}${maybe.cause !== undefined ? ` ${errorText(maybe.cause, seen)}` : ""}`
  }
  return String(error)
}

async function eventHead(api: TestApi): Promise<number> {
  const [row] = await api.db.execute<{ id: string | number | null }>(sql`select max(id) as id from bord.event_log`)
  return Number(row?.id ?? 0)
}

async function cursorPositions(api: TestApi): Promise<{ inbox: number; webhooks: number }> {
  const rows = await api.db.execute<{ name: string; position: string }>(sql`
    select name, position from bord.worker_cursors where name in ('inbox', 'webhooks')
  `)
  const byName = new Map(rows.map((row) => [row.name, Number(row.position)]))
  const inbox = byName.get("inbox")
  const webhooksPosition = byName.get("webhooks")
  assert.ok(inbox !== undefined && Number.isFinite(inbox), "missing inbox cursor")
  assert.ok(webhooksPosition !== undefined && Number.isFinite(webhooksPosition), "missing webhooks cursor")
  return { inbox, webhooks: webhooksPosition }
}

type PublicationLockObservation = {
  waiterObserved: boolean
  maxWaitersObserved: number
  artificialHeldXact: boolean
  artificialHoldMs: number
  blockedInsertWaitMs: number
}

/**
 * Hold the event/activity ordering advisory lock on a pooled connection, then
 * verify a separate pooled connection's event insert is queued in pg_locks
 * before releasing it. The recorded duration includes our controlled hold.
 */
async function observePublicationLockWait(
  api: TestApi,
  projectId: string
): Promise<PublicationLockObservation> {
  let readyResolve!: () => void
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve
  })
  let releaseResolve!: () => void
  const release = new Promise<void>((resolve) => {
    releaseResolve = resolve
  })
  let heldPid = 0
  let heldError: unknown
  let heldSettled = false
  const heldTx = api.db
    .transaction(async (tx) => {
      const [pidRow] = await tx.execute<{ pid: number | string }>(sql`select pg_backend_pid() as pid`)
      heldPid = Number(pidRow?.pid)
      await tx.execute(
        sql`select pg_advisory_xact_lock(${PUBLICATION_LOCK_KEY}::int, ${PUBLICATION_LOCK_SUBKEY}::int)`
      )
      readyResolve()
      await release
    })
    .then(
      () => {
        heldSettled = true
      },
      (error) => {
        heldError = error
        heldSettled = true
      }
    )

  try {
    await within(ready, "publication advisory lock holder", 3_000)
    assert.equal(heldSettled, false)
    const holdStartedAt = performance.now()
    let insertSettled = false
    let insertResult: Array<{ id: string | number }> | undefined
    let insertError: unknown
    const insertStartedAt = performance.now()
    const blockedInsert = api.db
      .execute<{ id: string | number }>(sql`
        insert into bord.event_log (type, project_id)
        values ('project.changed', ${projectId}::uuid)
        returning id
      `)
      .then(
        (rows) => {
          insertResult = rows
          insertSettled = true
        },
        (error) => {
          insertError = error
          insertSettled = true
        }
      )

    try {
      let waiterObserved = false
      let maxWaitersObserved = 0
      let waiterPid: number | undefined
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const rows = await api.db.execute<{ waiters: number | string; waiterPid: number | string | null }>(sql`
          select count(*)::int as waiters,
                 min(l.pid) as "waiterPid"
          from pg_locks l
          where l.locktype = 'advisory'
            and l.database = (select oid from pg_database where datname = current_database())
            and l.granted = false
            and l.classid = ${PUBLICATION_LOCK_KEY}::oid
            and l.objid = ${PUBLICATION_LOCK_SUBKEY}::oid
            and l.objsubid = 2
            and l.mode = 'ExclusiveLock'
            and l.pid <> ${heldPid}
        `)
        const waiters = Number(rows[0]?.waiters ?? 0)
        maxWaitersObserved = Math.max(maxWaitersObserved, waiters)
        if (waiters > 0) {
          waiterObserved = true
          waiterPid = rows[0]?.waiterPid === null || rows[0]?.waiterPid === undefined ? undefined : Number(rows[0].waiterPid)
          break
        }
        await delay(5)
      }
      assert.ok(waiterObserved, "blocked event insert was not observed in pg_locks on the publication advisory lock")
      assert.ok(waiterPid !== undefined && waiterPid !== heldPid, "waiter must use a separate pooled connection")
      assert.equal(insertSettled, false, "event insert finished while the publication lock was held")
      const releasedAt = performance.now()
      releaseResolve()
      await within(heldTx, "publication advisory lock release", 3_000)
      await within(blockedInsert, "blocked event insert to finish", 3_000)
      assert.equal(heldError, undefined)
      assert.equal(insertError, undefined)
      assert.equal(insertResult?.length, 1)
      assert.ok(insertResult![0]!.id !== undefined)
      return {
        waiterObserved,
        maxWaitersObserved,
        artificialHeldXact: true,
        artificialHoldMs: round(releasedAt - holdStartedAt),
        blockedInsertWaitMs: round(performance.now() - insertStartedAt),
      }
    } finally {
      releaseResolve()
      await Promise.allSettled([heldTx, blockedInsert])
    }
  } finally {
    releaseResolve()
    await Promise.allSettled([heldTx])
  }
}

type WebhookBacklogObservation = {
  slowHostDeliveries: number
  fastHostDeliveries: number
  fastProgressedWhileSlowHeld: boolean
  fastProgressMs: number
  fastFetchLatencyMs: ReturnType<typeof summarizeLatencies>
  slowArtificialHoldMs: number
  slowStillPendingDuringHold: boolean
  maxSlowInFlight: number
  delivered: number
  failed: number
  retried: number
  passes: number
}

async function observeWebhookBacklog(api: TestApi, projectId: string): Promise<WebhookBacklogObservation> {
  const [seedEvent] = await api.db
    .select({ id: eventLog.id, type: eventLog.type })
    .from(eventLog)
    .where(eq(eventLog.projectId, projectId))
    .orderBy(asc(eventLog.id))
    .limit(1)
  assert.ok(seedEvent, "missing own event for webhook backlog fixture")

  const hookSecret = "whsec_recovery_load_fixture_secret"
  const hookRows = await api.db
    .insert(webhooks)
    .values([
      ...Array.from({ length: SLOW_HOOKS }, (_, index) => ({
        url: `https://slow.example/recovery/${index}`,
        secret: hookSecret,
        events: [],
        projectId,
        active: true,
      })),
      ...Array.from({ length: FAST_HOOKS }, (_, index) => ({
        url: `https://fast.example/recovery/${index}`,
        secret: hookSecret,
        events: [],
        projectId,
        active: true,
      })),
    ])
    .returning({ id: webhooks.id, url: webhooks.url })
  const slowHookIds = new Set(hookRows.filter((row) => row.url.startsWith("https://slow.example/")).map((row) => row.id))
  const fastHookIds = new Set(hookRows.filter((row) => row.url.startsWith("https://fast.example/")).map((row) => row.id))
  assert.equal(slowHookIds.size, SLOW_HOOKS)
  assert.equal(fastHookIds.size, FAST_HOOKS)

  const dueBase = Date.now() - 120_000
  const deliveryRows = await api.db
    .insert(webhookDeliveries)
    .values(
      hookRows.map((hook, index) => ({
        webhookId: hook.id,
        eventId: seedEvent.id,
        eventType: seedEvent.type,
        nextAttemptAt: new Date(dueBase + index),
      }))
    )
    .returning({ id: webhookDeliveries.id, webhookId: webhookDeliveries.webhookId })
  const slowDeliveryIds = deliveryRows.filter((row) => slowHookIds.has(row.webhookId)).map((row) => row.id)
  const fastDeliveryIds = deliveryRows.filter((row) => fastHookIds.has(row.webhookId)).map((row) => row.id)
  const allDeliveryIds = deliveryRows.map((row) => row.id)
  assert.equal(slowDeliveryIds.length, SLOW_HOOKS)
  assert.equal(fastDeliveryIds.length, FAST_HOOKS)

  let releaseSlow!: () => void
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve
  })
  const calls = new Map<string, number>()
  const fastLatencies: number[] = []
  let slowInFlight = 0
  let maxSlowInFlight = 0
  let firstSlowStartedAt: number | undefined

  const fetchImpl: typeof globalThis.fetch = (input, init) => {
    const urlText = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const host = new URL(urlText).hostname.toLowerCase()
    const deliveryId = new Headers(init?.headers).get("x-bord-delivery") ?? ""
    assert.ok(deliveryId, "webhook delivery missing id header")
    calls.set(deliveryId, (calls.get(deliveryId) ?? 0) + 1)

    if (host === "slow.example") {
      firstSlowStartedAt ??= performance.now()
      slowInFlight++
      maxSlowInFlight = Math.max(maxSlowInFlight, slowInFlight)
      const signal = init?.signal
      return new Promise<Response>((resolve, reject) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          slowInFlight--
          resolve(new Response("ok", { status: 200 }))
        }
        const abort = () => {
          if (settled) return
          settled = true
          slowInFlight--
          const reason = signal?.reason
          reject(reason instanceof Error ? reason : new Error("slow delivery aborted"))
        }
        if (signal?.aborted) {
          abort()
          return
        }
        signal?.addEventListener("abort", abort, { once: true })
        slowGate.then(() => {
          signal?.removeEventListener("abort", abort)
          finish()
        })
      })
    }
    if (host === "fast.example") {
      const started = performance.now()
      const response = new Response("ok", { status: 200 })
      fastLatencies.push(performance.now() - started)
      return Promise.resolve(response)
    }
    return Promise.reject(new Error(`unexpected webhook destination: ${host}`))
  }

  const options = {
    fetch: fetchImpl,
    allowPrivateUrls: true,
    timeoutMs: 5_000,
    backoffMs: [60_000],
    concurrency: 8,
    perDestination: 2,
    batch: SLOW_HOOKS + FAST_HOOKS,
  }
  const totals = { delivered: 0, failed: 0, retried: 0 }
  let runError: unknown
  let firstResult: Awaited<ReturnType<typeof deliverDue>> | undefined
  const runStartedAt = performance.now()
  const firstRun = deliverDue(api.db, options).then(
    (result) => {
      firstResult = result
      return result
    },
    (error) => {
      runError = error
      return undefined
    }
  )

  let fastProgressMs = 0
  let slowHeldMs = 0
  let fastDelivered = 0
  let failure: unknown
  try {
    const progressDeadline = Date.now() + 4_000
    while (Date.now() < progressDeadline) {
      const rows = await api.db
        .select({ id: webhookDeliveries.id, status: webhookDeliveries.status })
        .from(webhookDeliveries)
        .where(inArray(webhookDeliveries.id, fastDeliveryIds))
      fastDelivered = rows.filter((row) => row.status === "delivered").length
      if (fastDelivered === FAST_HOOKS || runError !== undefined) break
      await delay(5)
    }
    fastProgressMs = performance.now() - runStartedAt
    assert.equal(runError, undefined)
    assert.equal(fastDelivered, FAST_HOOKS, "fast host deliveries did not progress while the slow host was held")
    const slowRows = await api.db
      .select({ status: webhookDeliveries.status, deliveredAt: webhookDeliveries.deliveredAt })
      .from(webhookDeliveries)
      .where(inArray(webhookDeliveries.id, slowDeliveryIds))
    assert.equal(slowRows.length, SLOW_HOOKS)
    assert.ok(
      slowRows.every((row) => row.status === "pending" && row.deliveredAt === null),
      "slow host deliveries settled before the artificial hold was released"
    )
    assert.ok(slowInFlight > 0 && slowInFlight <= 2, "slow host in-flight attempts should respect the destination cap")
    assert.ok(maxSlowInFlight <= 2)
    slowHeldMs = performance.now() - (firstSlowStartedAt ?? runStartedAt)
  } catch (error) {
    failure = error
  } finally {
    releaseSlow()
  }
  if (failure !== undefined) {
    await Promise.allSettled([firstRun])
    throw failure
  }

  await within(firstRun, "deliverDue slow backlog pass", 8_000)
  assert.equal(runError, undefined)
  assert.ok(firstResult)
  totals.delivered += firstResult.delivered
  totals.failed += firstResult.failed
  totals.retried += firstResult.retried
  let passes = 1
  const totalDeliveries = SLOW_HOOKS + FAST_HOOKS
  while (passes < 10 && totals.delivered < totalDeliveries) {
    const result = await within(deliverDue(api.db, options), "deliverDue backlog drain pass", 8_000)
    passes++
    totals.delivered += result.delivered
    totals.failed += result.failed
    totals.retried += result.retried
    if (result.delivered === 0 && result.failed === 0 && result.retried === 0) break
  }

  assert.equal(totals.failed, 0)
  assert.equal(totals.retried, 0)
  assert.equal(totals.delivered, totalDeliveries)
  const finalRows = await api.db
    .select({ id: webhookDeliveries.id, status: webhookDeliveries.status, attempts: webhookDeliveries.attempts })
    .from(webhookDeliveries)
    .where(inArray(webhookDeliveries.id, allDeliveryIds))
  assert.equal(finalRows.length, totalDeliveries)
  assert.ok(finalRows.every((row) => row.status === "delivered" && row.attempts === 1))
  assert.equal(calls.size, totalDeliveries)
  for (const count of calls.values()) assert.equal(count, 1)

  return {
    slowHostDeliveries: SLOW_HOOKS,
    fastHostDeliveries: FAST_HOOKS,
    fastProgressedWhileSlowHeld: true,
    fastProgressMs: round(fastProgressMs),
    fastFetchLatencyMs: summarizeLatencies(fastLatencies),
    slowArtificialHoldMs: round(slowHeldMs),
    slowStillPendingDuringHold: true,
    maxSlowInFlight,
    delivered: totals.delivered,
    failed: totals.failed,
    retried: totals.retried,
    passes,
  }
}

export async function runRecoveryLoad(api: TestApi): Promise<Record<string, unknown>> {
  const tag = randomUUID().replaceAll("-", "").slice(0, 12)
  const projectKey = `R${tag.slice(0, 5).toUpperCase()}`
  const fixture = {
    fn: `bord.recovery_abort_${tag}`,
    trigger: `recovery_abort_${tag}`,
  }
  let fixtureDropNeeded = false
  const userIds: string[] = []
  let projectId: string | undefined

  async function dropFixture() {
    if (!fixtureDropNeeded) return
    await api.db.execute(sql.raw(`drop trigger if exists ${fixture.trigger} on bord.worker_cursors`))
    await api.db.execute(sql.raw(`drop function if exists ${fixture.fn}()`))
    fixtureDropNeeded = false
  }

  try {
    const owner = await api.user(`recovery${tag}owner`, "admin")
    const assigneeA = await api.user(`recovery${tag}alice`)
    const assigneeB = await api.user(`recovery${tag}bob`)
    userIds.push(owner.id, assigneeA.id, assigneeB.id)
    const ownerClient = api.as(owner)
    const project = await ownerClient.projects.create({ key: projectKey, name: "Recovery load" })
    projectId = project.id
    const agentKeys = await Promise.all(
      Array.from({ length: AGENT_COUNT }, (_, index) =>
        api.agentKey(owner, `recovery-agent-${index}-${tag}`, project.id)
      )
    )
    const agents = agentKeys.map((key) => api.asAgent(key))

    // Concurrent SDK claims and completions, with several agents contending for every task.
    const claimIssues: string[] = []
    for (let index = 0; index < CLAIM_ISSUES; index++) {
      const issue = await ownerClient.issues.create({
        project: projectKey,
        title: `Concurrent issue ${index + 1}`,
      })
      claimIssues.push(issue.id)
    }
    const allTasks: Array<{ id: string; issueId: string }> = []
    for (const issueId of claimIssues) {
      for (let index = 0; index < TASKS_PER_ISSUE; index++) {
        const { task } = await ownerClient.tasks.create(issueId, {
          text: `Concurrent task ${allTasks.length + 1}`,
        })
        allTasks.push({ id: task.id, issueId })
      }
    }

    const claimAttempts = await within(
      Promise.all(
        allTasks.flatMap((task) =>
          agents.map(async (agent, agentIndex) => {
            const started = performance.now()
            try {
              const claim = await agent.tasks.claim(task.id, { lease: 120 })
              return {
                taskId: task.id,
                agentIndex,
                latencyMs: performance.now() - started,
                ok: true as const,
                claim,
              }
            } catch (error) {
              return {
                taskId: task.id,
                agentIndex,
                latencyMs: performance.now() - started,
                ok: false as const,
                error,
              }
            }
          })
        )
      ),
      "concurrent SDK claims",
      STEP_TIMEOUT_MS
    )

    const attemptsByTask = new Map<string, typeof claimAttempts>()
    for (const attempt of claimAttempts) {
      const list = attemptsByTask.get(attempt.taskId) ?? []
      list.push(attempt)
      attemptsByTask.set(attempt.taskId, list)
    }
    assert.equal(attemptsByTask.size, allTasks.length)

    const claimLatencies: number[] = []
    const winners = new Map<string, { agentIndex: number; claim: ClaimResponse }>()
    let rejectedClaims = 0
    for (const task of allTasks) {
      const attempts = attemptsByTask.get(task.id)
      assert.ok(attempts)
      assert.equal(attempts.length, AGENT_COUNT)
      for (const attempt of attempts) claimLatencies.push(attempt.latencyMs)
      const successful = attempts.filter((attempt) => attempt.ok)
      const conflicts = attempts.filter((attempt) => !attempt.ok)
      assert.equal(successful.length, 1, `task ${task.id} must have exactly one successful claim`)
      assert.equal(conflicts.length, AGENT_COUNT - 1)
      const winner = successful[0]!
      assert.ok(winner.ok)
      assert.equal(winner.claim.task.id, task.id)
      assert.equal(winner.claim.task.state, "claimed")
      assert.equal(winner.claim.epoch, 1)
      for (const conflict of conflicts) {
        assert.ok(!conflict.ok)
        assert.equal(statusOf(conflict.error), 409)
        rejectedClaims++
      }
      winners.set(task.id, { agentIndex: winner.agentIndex, claim: winner.claim })
    }

    const completionLatencies: number[] = []
    const completedTasks = await within(
      Promise.all(
        allTasks.map(async (task) => {
          const winner = winners.get(task.id)
          assert.ok(winner)
          const result = `recovery complete ${task.id}`
          const started = performance.now()
          const done = await agents[winner.agentIndex]!.tasks.complete(task.id, {
            epoch: winner.claim.epoch,
            token: winner.claim.token,
            result,
          })
          completionLatencies.push(performance.now() - started)
          assert.equal(done.state, "completed")
          assert.equal(done.claim, null)
          assert.equal(done.result, result)
          return done
        })
      ),
      "concurrent SDK completions",
      STEP_TIMEOUT_MS
    )
    assert.equal(completedTasks.length, allTasks.length)

    const finalIssues = await Promise.all(claimIssues.map((issueId) => ownerClient.issues.get(issueId)))
    for (const issue of finalIssues) {
      assert.equal(issue.state, "in_review")
      assert.equal(issue.needsInput, false)
      assert.deepEqual(issue.taskCounts, {
        total: TASKS_PER_ISSUE,
        completed: TASKS_PER_ISSUE,
        blocked: 0,
        awaitingApproval: 0,
      })
      const listed = await ownerClient.tasks.list(issue.id)
      assert.equal(listed.items.length, TASKS_PER_ISSUE)
      for (const task of listed.items) {
        assert.equal(task.state, "completed")
        assert.equal(task.claim, null)
        assert.equal(task.awaitingApproval, false)
      }
    }
    const storedTaskRows = await api.db
      .select({ id: tasks.id, state: tasks.state, epoch: tasks.epoch, tokenHash: tasks.tokenHash })
      .from(tasks)
      .where(inArray(tasks.id, allTasks.map((task) => task.id)))
    assert.equal(storedTaskRows.length, allTasks.length)
    for (const row of storedTaskRows) {
      assert.equal(row.state, "completed")
      assert.equal(row.epoch, 1)
      assert.equal(row.tokenHash, null)
    }
    const transitionCounts = await api.db.execute<{ claimed: number; completed: number }>(sql`
      select
        count(*) filter (where data->>'boardEvent' = 'task.claimed')::int as claimed,
        count(*) filter (where data->>'boardEvent' = 'task.completed')::int as completed
      from bord.event_log
      where project_id = ${projectId}::uuid and type = 'task.changed'
    `)
    assert.equal(Number(transitionCounts[0]?.claimed), allTasks.length)
    assert.equal(Number(transitionCounts[0]?.completed), allTasks.length)

    const publicationLock = await observePublicationLockWait(api, projectId)

    // Start both consumers at the current head before generating fresh inbox events.
    const startHead = await eventHead(api)
    await api.db.execute(sql`
      insert into bord.worker_cursors (name, position)
      values ('inbox', ${String(startHead)}), ('webhooks', ${String(startHead)})
      on conflict (name) do update
        set position = excluded.position, updated_at = now()
    `)
    const initialWorkerA = createWorker({ db: api.db }, { batchSize: INBOX_BATCH_SIZE })
    const initialWorkerB = createWorker({ db: api.db }, { batchSize: INBOX_BATCH_SIZE })
    await Promise.all([initialWorkerA.start(), initialWorkerB.start()])
    assert.deepEqual(await cursorPositions(api), { inbox: startHead, webhooks: startHead })

    const inboxIssueIds: string[] = []
    const inboxRecipients = new Map<string, string>()
    for (let index = 0; index < INBOX_ISSUES; index++) {
      const recipient = index % 2 === 0 ? assigneeA : assigneeB
      const issue = await ownerClient.issues.create({
        project: projectKey,
        title: `Inbox recovery ${index + 1}`,
        assigneeUserId: recipient.id,
      })
      inboxIssueIds.push(issue.id)
      inboxRecipients.set(issue.id, recipient.id)
    }
    const allOwnIssueIds = [...claimIssues, ...inboxIssueIds]
    const headBeforeFailure = await eventHead(api)
    assert.ok(headBeforeFailure > startHead)
    const cursorsBeforeFailure = await cursorPositions(api)
    assert.deepEqual(cursorsBeforeFailure, { inbox: startHead, webhooks: startHead })
    const inboxRowsBefore = await api.db
      .select({ id: inboxItems.id })
      .from(inboxItems)
      .where(inArray(inboxItems.issueId, allOwnIssueIds))
      .orderBy(asc(inboxItems.id))
    assert.equal(inboxRowsBefore.length, 0)

    // Fail the batch after fan-out writes but during the cursor update.
    fixtureDropNeeded = true
    await api.db.execute(sql.raw(`
      create or replace function ${fixture.fn}() returns trigger language plpgsql as $$
      begin
        if new.name = 'inbox' then
          if not exists (select 1 from bord.inbox_items where source_event_id > ${startHead}) then
            raise exception 'cursor advanced before inbox fan-out';
          end if;
          raise exception 'recovery fixture: abort inbox cursor update';
        end if;
        return new;
      end
      $$
    `))
    await api.db.execute(sql.raw(`
      create trigger ${fixture.trigger}
      before insert or update on bord.worker_cursors
      for each row execute function ${fixture.fn}()
    `))

    let interruption: unknown
    try {
      await within(initialWorkerA.processEvents(), "interrupted inbox batch", 10_000)
    } catch (error) {
      interruption = error
    } finally {
      await dropFixture()
    }
    assert.ok(interruption instanceof Error, "interrupted inbox transaction should have failed")
    assert.match(errorText(interruption), /recovery fixture/)
    assert.deepEqual(await cursorPositions(api), cursorsBeforeFailure)
    assert.equal(await eventHead(api), headBeforeFailure)
    const inboxRowsAfterFailure = await api.db
      .select({ id: inboxItems.id })
      .from(inboxItems)
      .where(inArray(inboxItems.issueId, allOwnIssueIds))
      .orderBy(asc(inboxItems.id))
    assert.deepEqual(
      inboxRowsAfterFailure.map((row) => row.id),
      inboxRowsBefore.map((row) => row.id)
    )

    // Restart fresh consumers and drain with two concurrent bounded small-batch workers.
    const restartedA = createWorker({ db: api.db }, { batchSize: RECOVERY_BATCH_SIZE })
    const restartedB = createWorker({ db: api.db }, { batchSize: RECOVERY_BATCH_SIZE })
    await Promise.all([restartedA.start(), restartedB.start()])

    let monitorRunning = true
    let monitorError: unknown
    let monitorSamples = 0
    let cursorRegressions = 0
    const monitor = (async () => {
      try {
        let previous = await cursorPositions(api)
        while (monitorRunning) {
          const current = await cursorPositions(api)
          if (current.inbox < previous.inbox || current.webhooks < previous.webhooks) cursorRegressions++
          previous = current
          monitorSamples++
          if (!monitorRunning) break
          await delay(2)
        }
      } catch (error) {
        monitorError = error
      }
    })()

    const maxPerWorkerCall = RECOVERY_BATCH_SIZE * 2
    let rounds = 0
    let lastCursors = await cursorPositions(api)
    let drained = false
    const drainDeadline = Date.now() + 20_000
    try {
      while (Date.now() < drainDeadline) {
        assert.ok(rounds < 500, "inbox recovery did not finish in bounded rounds")
        const [handledA, handledB] = await within(
          Promise.all([restartedA.processEvents(), restartedB.processEvents()]),
          "concurrent inbox recovery pass",
          5_000
        )
        rounds++
        assert.ok(handledA >= 0 && handledA <= maxPerWorkerCall)
        assert.ok(handledB >= 0 && handledB <= maxPerWorkerCall)
        const current = await cursorPositions(api)
        assert.ok(current.inbox >= lastCursors.inbox, "inbox cursor regressed between batches")
        assert.ok(current.webhooks >= lastCursors.webhooks, "webhooks cursor regressed between batches")
        lastCursors = current
        if (handledA === 0 && handledB === 0) {
          drained = true
          break
        }
      }
      assert.ok(drained, "inbox recovery timed out before draining")
    } finally {
      monitorRunning = false
      await monitor
    }
    assert.equal(monitorError, undefined)
    assert.equal(cursorRegressions, 0)

    const finalCursors = await cursorPositions(api)
    const finalHead = await eventHead(api)
    assert.equal(finalCursors.inbox, finalHead)
    assert.equal(finalCursors.webhooks, finalHead)

    const changedEvents = await api.db
      .select({ id: eventLog.id, issueId: eventLog.issueId, userId: eventLog.userId })
      .from(eventLog)
      .where(and(eq(eventLog.type, "inbox.changed"), inArray(eventLog.issueId, inboxIssueIds)))
      .orderBy(asc(eventLog.id))
    assert.equal(changedEvents.length, INBOX_ISSUES)
    const maxChangedId = changedEvents[changedEvents.length - 1]!.id
    assert.ok(finalCursors.inbox >= maxChangedId)
    assert.ok(finalCursors.webhooks >= maxChangedId)
    for (const changedEvent of changedEvents) {
      assert.ok(changedEvent.issueId)
      assert.equal(changedEvent.userId, inboxRecipients.get(changedEvent.issueId))
      assert.ok(changedEvent.id <= finalHead)
    }

    const inboxRows = await api.db
      .select({
        id: inboxItems.id,
        sourceEventId: inboxItems.sourceEventId,
        userId: inboxItems.userId,
        kind: inboxItems.kind,
        issueId: inboxItems.issueId,
      })
      .from(inboxItems)
      .where(inArray(inboxItems.issueId, inboxIssueIds))
      .orderBy(asc(inboxItems.sourceEventId), asc(inboxItems.userId), asc(inboxItems.id))
    assert.equal(inboxRows.length, INBOX_ISSUES)
    const sourceEvents = await api.db
      .select({ id: eventLog.id, issueId: eventLog.issueId })
      .from(eventLog)
      .where(and(eq(eventLog.type, "issue.created"), inArray(eventLog.issueId, inboxIssueIds)))
    assert.equal(sourceEvents.length, INBOX_ISSUES)
    const sourceByIssue = new Map(sourceEvents.map((row) => [row.issueId!, row.id]))
    const tuples = new Set<string>()
    const sourceRecipientPairs = new Set<string>()
    const seenSourceIds = new Set<number>()
    for (const row of inboxRows) {
      const sourceEventId = row.sourceEventId
      assert.ok(sourceEventId !== null)
      assert.ok(row.issueId)
      assert.equal(row.kind, "assigned")
      assert.equal(row.userId, inboxRecipients.get(row.issueId))
      assert.equal(sourceEventId, sourceByIssue.get(row.issueId))
      assert.ok(sourceEventId > startHead && sourceEventId <= finalHead)
      seenSourceIds.add(sourceEventId)
      const tuple = `${sourceEventId}:${row.userId}:${row.kind}`
      assert.equal(tuples.has(tuple), false, "duplicate inbox source/recipient/kind tuple")
      tuples.add(tuple)
      const pair = `${sourceEventId}:${row.userId}`
      assert.equal(sourceRecipientPairs.has(pair), false, "duplicate inbox source/recipient pair")
      sourceRecipientPairs.add(pair)
    }
    assert.equal(tuples.size, inboxRows.length)
    assert.equal(seenSourceIds.size, INBOX_ISSUES)
    for (const source of sourceEvents) assert.ok(seenSourceIds.has(source.id))

    const webhookBacklog = await observeWebhookBacklog(api, projectId)

    return {
      concurrentTasks: {
        issues: CLAIM_ISSUES,
        tasks: allTasks.length,
        agents: AGENT_COUNT,
        claimAttempts: claimAttempts.length,
        successfulClaims: allTasks.length,
        rejectedClaims,
        claimLatencyMs: summarizeLatencies(claimLatencies),
        completeLatencyMs: summarizeLatencies(completionLatencies),
        finalIssuesInReview: finalIssues.length,
      },
      publicationAdvisoryLock: {
        key: `${PUBLICATION_LOCK_KEY},${PUBLICATION_LOCK_SUBKEY}`,
        ...publicationLock,
      },
      inboxRecovery: {
        startHead,
        finalHead,
        sourceIssues: INBOX_ISSUES,
        recoveryBatchSize: RECOVERY_BATCH_SIZE,
        interruptedBatchRolledBack: true,
        cursorRegressions,
        cursorMonitorSamples: monitorSamples,
        concurrentRounds: rounds,
        inboxItems: inboxRows.length,
        inboxChangedEvents: changedEvents.length,
        duplicateSourceRecipientTuples: 0,
      },
      webhookBacklog,
    }
  } finally {
    let cleanupError: unknown
    try {
      await dropFixture()
    } catch (error) {
      cleanupError ??= error
    }
    try {
      if (projectId) {
        await api.db.delete(webhooks).where(eq(webhooks.projectId, projectId))
        await api.db.delete(projects).where(eq(projects.id, projectId))
      }
    } catch (error) {
      cleanupError ??= error
    }
    try {
      if (userIds.length > 0) await api.db.delete(users).where(inArray(users.id, userIds))
    } catch (error) {
      cleanupError ??= error
    }
    if (cleanupError !== undefined) throw cleanupError
  }
}
