/**
 * Outgoing webhook delivery.
 *
 * Enqueue: each event (but per-user `inbox.changed`) becomes one delivery per
 * active webhook that wants it (its `events`, or all when empty; its project,
 * or all when null). Deliver: POST the `BordEvent` JSON, signed with the
 * webhook's secret; a 2xx is delivered, anything else is retried with backoff
 * until `maxAttempts`, then `failed`. Every attempt updates the delivery row.
 * Due checks and attempt times use the database clock.
 *
 * Headers:
 * - `x-bord-signature-256: sha256=<hex HMAC-SHA256(secret, raw body)>`
 * - `x-bord-event: <type>`, `x-bord-delivery: <delivery id>`, `x-bord-attempt: <n>`
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import type { ActorRef } from "@bord/contracts"
import { type Db, type EventLogRow, eventLog, type Tx, type WebhookRow, webhookDeliveries, webhooks } from "@bord/db"
import { and, eq, inArray, sql } from "drizzle-orm"
import {
  allowPrivateWebhookUrls,
  checkResolvedWebhookHost,
  checkWebhookUrl,
  type HostLookup,
} from "../../api/src/services/webhook-url.ts"
import { eventActors, toBordEvent } from "./event-log.ts"

export const SIGNATURE_HEADER = "x-bord-signature-256"

/** Retry delays after attempt 1, 2, …: 1m, 5m, 30m, 2h, 12h. Six attempts in all. */
export const DEFAULT_BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000]

export function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`
}

/** For receivers (and tests): constant-time check of a signature header. */
export function verifySignature(secret: string, body: string, header: string | null): boolean {
  if (!header) return false
  const a = Buffer.from(sign(secret, body))
  const b = Buffer.from(header)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Queues the event for every webhook that wants it. In the caller's transaction. */
export async function enqueueDeliveries(tx: Tx, event: EventLogRow): Promise<number> {
  if (event.type === "inbox.changed") return 0
  const targets = await tx
    .select({ id: webhooks.id })
    .from(webhooks)
    .where(
      and(
        eq(webhooks.active, true),
        sql`(cardinality(${webhooks.events}) = 0 or ${event.type} = any(${webhooks.events}))`,
        sql`(${webhooks.projectId} is null or ${webhooks.projectId} = ${event.projectId})`
      )
    )
  if (!targets.length) return 0
  await tx
    .insert(webhookDeliveries)
    .values(targets.map((t) => ({ webhookId: t.id, eventId: event.id, eventType: event.type })))
    .onConflictDoNothing()
  return targets.length
}

export type DeliveryOptions = {
  fetch?: typeof globalThis.fetch
  backoffMs?: number[]
  /** Single deadline for one attempt, covering DNS, fetch, and response cancellation. */
  timeoutMs?: number
  /** Maximum attempts (deliveries claimed) in one pass. */
  batch?: number
  /** Maximum in-flight delivery attempts in one pass (default 8). */
  concurrency?: number
  /** Maximum in-flight attempts per normalized destination host (default 2, capped at concurrency). */
  perDestination?: number
  /** Allow delivering to loopback/private/link-local addresses (defaults to `BORD_WEBHOOK_ALLOW_PRIVATE=true` or when a custom `fetch` is passed). */
  allowPrivateUrls?: boolean
  /** Optional DNS lookup override (for tests). */
  lookup?: HostLookup
}

type DueCandidate = {
  id: string
  webhookId: string
  url: string
}

type ClaimedDelivery = {
  id: string
  webhookId: string
  eventId: number
  attempts: number
}

type AttemptOutcome = {
  attempts: number
  responseStatus: number | null
  error: string | null
  blocked: boolean
}

type WaveConfig = {
  batch: number
  concurrency: number
  perDestination: number
  timeoutMs: number
  backoff: number[]
  maxAttempts: number
  fetchFn: typeof globalThis.fetch
  allowPrivate: boolean
  lookup?: HostLookup
}

type WaveResult = {
  candidates: number
  claimed: number
  delivered: number
  failed: number
  retried: number
  stale: number
}

/** New waves are admitted only during this slice from the start of a pass. */
const WAVE_ADMISSION_BUDGET_MS = 250

const positiveInt = (value: number | undefined, fallback: number) => {
  if (value === undefined) return fallback
  const n = Math.floor(value)
  return Number.isFinite(n) && n > 0 ? n : 1
}

/** Normalized destination shared by hooks on the same host (ports/paths collapse). */
function destinationOfUrl(url: string, webhookId: string): string {
  const parsed = checkWebhookUrl(url, { allowPrivateUrls: true })
  return parsed.ok ? parsed.hostname : `invalid:${webhookId}`
}

/**
 * One ordered, bounded per-webhook read (using the partial pending index)
 * rather than a window over every due row. The outer order still gives the
 * oldest due candidate per destination to the fair picker. Each webhook's URL
 * rides along so destination grouping does not fetch every hook's secret.
 */
async function selectDueCandidates(db: Db, perWebhookLimit: number): Promise<DueCandidate[]> {
  const rows = await db.execute<DueCandidate>(sql`
    select
      d.id as "id",
      w.id as "webhookId",
      w.url as "url"
    from bord.webhooks w
    join lateral (
      select
        d.id,
        d.next_attempt_at
      from bord.webhook_deliveries d
      where d.webhook_id = w.id
        and d.status = 'pending'
        and d.next_attempt_at <= now()
      order by d.next_attempt_at asc, d.id asc
      limit ${perWebhookLimit}
    ) d on true
    order by d.next_attempt_at asc, d.id asc
  `)
  return rows.map((row) => ({ id: row.id, webhookId: row.webhookId, url: row.url }))
}

/**
 * Round-robin destinations by their oldest due candidate, taking at most one
 * from each destination per round, at most `perDestination` per destination,
 * and at most `limit` overall. Extra ordered candidates let the locking query
 * skip rows another worker already locked without exceeding the host cap.
 */
function pickFairCandidates(
  candidates: DueCandidate[],
  limit: number,
  perDestination: number
): DueCandidate[] {
  const queues = new Map<string, { candidate: DueCandidate; order: number }[]>()
  candidates.forEach((candidate, order) => {
    const destination = destinationOfUrl(candidate.url, candidate.webhookId)
    const entry = { candidate, order }
    const queue = queues.get(destination)
    if (queue) queue.push(entry)
    else queues.set(destination, [entry])
  })

  const chosen: DueCandidate[] = []
  const chosenByDestination = new Map<string, number>()
  while (chosen.length < limit) {
    const heads: { destination: string; order: number }[] = []
    for (const [destination, queue] of queues) {
      if (!queue.length || (chosenByDestination.get(destination) ?? 0) >= perDestination) continue
      heads.push({ destination, order: queue[0]!.order })
    }
    if (!heads.length) break
    heads.sort((a, b) => a.order - b.order)
    for (const head of heads) {
      if (chosen.length >= limit) break
      const next = queues.get(head.destination)!.shift()!
      chosen.push(next.candidate)
      chosenByDestination.set(head.destination, (chosenByDestination.get(head.destination) ?? 0) + 1)
    }
  }
  return chosen
}

/**
 * Re-apply the per-destination cap against the current hook URLs fetched for
 * this wave, so a URL that changed after candidate selection cannot bypass
 * the host limit.
 */
function capByCurrentDestination(
  candidates: DueCandidate[],
  hookUrlsById: Map<string, string>,
  perDestination: number
): DueCandidate[] {
  const kept: DueCandidate[] = []
  const counts = new Map<string, number>()
  for (const candidate of candidates) {
    const url = hookUrlsById.get(candidate.webhookId)
    const destination = url !== undefined ? destinationOfUrl(url, candidate.webhookId) : `missing:${candidate.webhookId}`
    const count = counts.get(destination) ?? 0
    if (count >= perDestination) continue
    counts.set(destination, count + 1)
    kept.push(candidate)
  }
  return kept
}

/**
 * Short claim transaction: lock still-pending, still-due rows in the fair
 * candidate order with SKIP LOCKED (bounded extra candidates replace rows
 * taken by another worker), lease up to `limit` for 10 minutes and stamp this
 * wave's token. Network I/O happens after commit.
 */
async function claimDeliveries(
  db: Db,
  candidates: DueCandidate[],
  limit: number
): Promise<{ claimToken: string; deliveries: ClaimedDelivery[] }> {
  const claimToken = randomUUID()
  const deliveries = await db.transaction(async (tx): Promise<ClaimedDelivery[]> => {
    const ids = candidates.map((candidate) => candidate.id)
    const locked = await tx.execute<{ id: string }>(sql`
      select d.id
      from bord.webhook_deliveries d
      where d.id = any(${sql.param(ids)}::uuid[])
        and d.status = 'pending'
        and d.next_attempt_at <= now()
      order by array_position(${sql.param(ids)}::uuid[], d.id)
      limit ${limit}
      for update of d skip locked
    `)
    if (!locked.length) return []
    const lockedIds = locked.map((row) => row.id)
    const rows = await tx.execute<ClaimedDelivery>(sql`
      update bord.webhook_deliveries
      set next_attempt_at = now() + interval '10 minutes',
          claim_token = ${claimToken}::uuid
      where id = any(${sql.param(lockedIds)}::uuid[])
      returning
        id,
        webhook_id as "webhookId",
        event_id as "eventId",
        attempts
    `)
    return rows.map((row) => ({
      ...row,
      eventId: Number(row.eventId),
      attempts: Number(row.attempts),
    }))
  })
  return { claimToken, deliveries }
}

/** One absolute deadline for DNS, fetch, and response cancellation. */
async function withDeadline<T>(
  timeoutMs: number,
  work: (
    signal: AbortSignal,
    race: <U>(promise: Promise<U>) => Promise<U>,
    expired: () => boolean
  ) => Promise<T>
): Promise<T> {
  const controller = new AbortController()
  const deadlineAt = Date.now() + timeoutMs
  const deadlineError = new Error("webhook delivery timed out")
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let rejectDeadline: (reason: Error) => void = () => {}
  const deadline = new Promise<never>((_, reject) => {
    rejectDeadline = reject
  })
  const expire = () => {
    if (timedOut) return
    timedOut = true
    rejectDeadline(deadlineError)
    controller.abort(deadlineError)
  }
  timer = setTimeout(expire, Math.max(0, timeoutMs))
  const race = <U>(promise: Promise<U>): Promise<U> => Promise.race([promise, deadline])
  const expired = () => {
    if (timedOut) return true
    if (Date.now() >= deadlineAt) {
      expire()
      return true
    }
    return false
  }
  try {
    return await race(work(controller.signal, race, expired))
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
}

async function performAttempt(
  delivery: ClaimedDelivery,
  hook: WebhookRow | undefined,
  event: EventLogRow | undefined,
  actors: Map<string, ActorRef>,
  options: {
    fetchFn: typeof globalThis.fetch
    allowPrivate: boolean
    lookup?: HostLookup
    timeoutMs: number
  }
): Promise<AttemptOutcome> {
  const attempts = delivery.attempts + 1
  let responseStatus: number | null = null
  let error: string | null = null
  let blocked = false
  if (!hook || !hook.active) error = "webhook is inactive"
  else if (!event) error = "event no longer exists"
  else {
    const urlCheck = checkWebhookUrl(hook.url, { allowPrivateUrls: options.allowPrivate })
    if (!urlCheck.ok) {
      error = urlCheck.reason
      blocked = true
    } else {
      const body = JSON.stringify(toBordEvent(event, actors))
      try {
        await withDeadline(options.timeoutMs, async (signal, race, expired) => {
          const timeoutError = () => new Error("webhook delivery timed out")
          if (!options.allowPrivate) {
            const dnsCheck = await race(checkResolvedWebhookHost(urlCheck.hostname, options.lookup))
            if (expired()) throw timeoutError()
            if (!dnsCheck.ok) {
              error = dnsCheck.reason
              blocked = dnsCheck.blocked
              return
            }
          }
          if (expired()) throw timeoutError()
          const response = await race(
            Promise.resolve(
              options.fetchFn(hook.url, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "user-agent": "bord-webhooks/0.0.1",
                  "x-bord-event": event.type,
                  "x-bord-delivery": delivery.id,
                  "x-bord-attempt": String(attempts),
                  [SIGNATURE_HEADER]: sign(hook.secret, body),
                },
                body,
                signal,
                redirect: "manual",
              })
            ).then((result) => {
              if (signal.aborted) void result.body?.cancel().catch(() => {})
              return result
            })
          )
          responseStatus = response.status
          if (response.body) await race(response.body.cancel().catch(() => {}))
          if (expired()) throw timeoutError()
          if (!response.ok) error = `answered ${response.status}`
        })
      } catch (e) {
        error = e instanceof Error ? e.message : String(e)
      }
    }
  }
  return { attempts, responseStatus, error, blocked }
}

/**
 * Fixed-size pool for one wave. Per-destination overlap is already bounded by
 * the wave's claim cap, so no second concurrency map is needed. On a task
 * error, stop pulling new tasks but await every in-flight settlement first.
 */
async function runBounded(tasks: (() => Promise<void>)[], concurrency: number): Promise<void> {
  let next = 0
  let firstError: unknown = null
  const worker = async () => {
    while (firstError === null) {
      const index = next++
      if (index >= tasks.length) return
      try {
        await tasks[index]!()
      } catch (error) {
        firstError ??= error
        return
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()))
  if (firstError !== null) throw firstError
}

/** One bounded, fair destination wave: select, claim, then settle outside locks. */
async function deliverWave(db: Db, config: WaveConfig): Promise<WaveResult> {
  const result: WaveResult = { candidates: 0, claimed: 0, delivered: 0, failed: 0, retried: 0, stale: 0 }
  const poolLimit = config.batch * 3
  const perWebhookLimit = Math.min(config.perDestination, poolLimit)
  const candidates = await selectDueCandidates(db, perWebhookLimit)
  result.candidates = candidates.length
  if (!candidates.length) return result

  const ordered = pickFairCandidates(candidates, poolLimit, config.perDestination)
  if (!ordered.length) return result

  const candidateHookIds = [...new Set(ordered.map((candidate) => candidate.webhookId))]
  const hookUrlRows = await db
    .select({ id: webhooks.id, url: webhooks.url })
    .from(webhooks)
    .where(inArray(webhooks.id, candidateHookIds))
  const hookUrlsById = new Map(hookUrlRows.map((hook) => [hook.id, hook.url]))
  const claimable = capByCurrentDestination(ordered, hookUrlsById, config.perDestination)
  if (!claimable.length) return result

  const { claimToken, deliveries } = await claimDeliveries(db, claimable, config.batch)
  if (!deliveries.length) return result
  result.claimed = deliveries.length

  const hookIds = [...new Set(deliveries.map((delivery) => delivery.webhookId))]
  const hookRows = await db.select().from(webhooks).where(inArray(webhooks.id, hookIds))
  const hooksById = new Map<string, WebhookRow>(hookRows.map((hook) => [hook.id, hook]))

  const claimedById = new Map(deliveries.map((delivery) => [delivery.id, delivery]))
  const orderedDeliveries = claimable
    .map((candidate) => claimedById.get(candidate.id))
    .filter((delivery): delivery is ClaimedDelivery => delivery !== undefined)

  const eventIds = [...new Set(orderedDeliveries.map((delivery) => delivery.eventId))]
  const events = await db.select().from(eventLog).where(inArray(eventLog.id, eventIds))
  const actors = await eventActors(db, events)
  const eventsById = new Map(events.map((event) => [event.id, event]))

  const tasks = orderedDeliveries.map((delivery) => async () => {
    const hook = hooksById.get(delivery.webhookId)
    const event = eventsById.get(delivery.eventId)
    const outcome = await performAttempt(delivery, hook, event, actors, {
      fetchFn: config.fetchFn,
      allowPrivate: config.allowPrivate,
      lookup: config.lookup,
      timeoutMs: config.timeoutMs,
    })
    const done = outcome.error === null
    const giveUp =
      !done && (outcome.attempts >= config.maxAttempts || !hook || !hook.active || !event || outcome.blocked)
    const retryDelayMs = config.backoff[outcome.attempts - 1] ?? 0
    const status = done ? "delivered" : giveUp ? "failed" : "pending"
    const deliveredAt = done ? sql`now()` : sql`null`
    const nextAttemptAt =
      done || giveUp ? sql`now()` : sql`now() + make_interval(secs => ${retryDelayMs / 1000})`
    const settled = await db.execute<{ id: string }>(sql`
      update bord.webhook_deliveries
      set attempts = ${outcome.attempts},
          last_attempt_at = now(),
          response_status = ${outcome.responseStatus},
          last_error = ${outcome.error},
          status = ${status},
          delivered_at = ${deliveredAt},
          next_attempt_at = ${nextAttemptAt},
          claim_token = null
      where id = ${delivery.id}::uuid
        and status = 'pending'
        and claim_token = ${claimToken}::uuid
      returning id
    `)
    if (!settled.length) {
      result.stale++
      return
    }
    if (done) result.delivered++
    else if (giveUp) result.failed++
    else result.retried++
  })

  await runBounded(tasks, config.concurrency)
  return result
}

/**
 * Attempts up to `batch` due deliveries by the database clock. Each wave
 * claims at most `perDestination` per host, round-robin across destinations;
 * further waves refill the remaining batch only while earlier waves succeeded
 * promptly within a short pass budget. Selected rows are leased for 10 minutes
 * with a fresh claim token in a short transaction, then delivered with bounded
 * concurrency outside any lock. Each attempt has one deadline covering DNS,
 * fetch, and response cancellation. Settles only update the row when its
 * pending status and claim token still match; abandoned leases become due again
 * after the database-clock lease.
 */
export async function deliverDue(db: Db, options: DeliveryOptions = {}): Promise<{ delivered: number; failed: number; retried: number }> {
  const tally = { delivered: 0, failed: 0, retried: 0 }
  const batch = Math.floor(options.batch ?? 20)
  if (!Number.isFinite(batch) || batch <= 0) return tally
  const concurrency = positiveInt(options.concurrency, 8)
  const perDestination = Math.min(concurrency, positiveInt(options.perDestination, 2))
  const timeoutMs = options.timeoutMs ?? 10_000
  const fetchFn = options.fetch ?? globalThis.fetch
  const allowPrivate =
    options.allowPrivateUrls !== undefined
      ? options.allowPrivateUrls
      : options.fetch !== undefined || allowPrivateWebhookUrls()
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS
  const maxAttempts = backoff.length + 1

  const config: Omit<WaveConfig, "batch"> = {
    concurrency,
    perDestination,
    timeoutMs,
    backoff,
    maxAttempts,
    fetchFn,
    allowPrivate,
    lookup: options.lookup,
  }

  const passStartedAt = Date.now()
  let claimedTotal = 0
  let firstAttempt = true
  while (claimedTotal < batch) {
    if (!firstAttempt && Date.now() - passStartedAt >= WAVE_ADMISSION_BUDGET_MS) break
    const wave = await deliverWave(db, { ...config, batch: batch - claimedTotal })
    firstAttempt = false
    if (wave.claimed === 0) {
      if (wave.candidates === 0) break
      const elapsed = Date.now() - passStartedAt
      if (elapsed >= WAVE_ADMISSION_BUDGET_MS) break
      await new Promise((resolve) => setTimeout(resolve, Math.min(5, WAVE_ADMISSION_BUDGET_MS - elapsed)))
      continue
    }
    claimedTotal += wave.claimed
    tally.delivered += wave.delivered
    tally.failed += wave.failed
    tally.retried += wave.retried
    if (wave.stale > 0 || wave.delivered !== wave.claimed) break
  }
  return tally
}
