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
import { createHmac, timingSafeEqual } from "node:crypto"
import { type Db, type EventLogRow, eventLog, type Tx, webhookDeliveries, webhooks } from "@bord/db"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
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
  timeoutMs?: number
  /** How many due deliveries one pass takes. */
  batch?: number
  /** Allow delivering to loopback/private/link-local addresses (defaults to `BORD_WEBHOOK_ALLOW_PRIVATE=true` or when a custom `fetch` is passed). */
  allowPrivateUrls?: boolean
  /** Optional DNS lookup override (for tests). */
  lookup?: HostLookup
}

/**
 * Attempts every delivery that's due, by the database clock. Each is first
 * pushed 10 minutes out (so a crash mid-request retries it later rather than
 * never), then settled.
 */
export async function deliverDue(db: Db, options: DeliveryOptions = {}): Promise<{ delivered: number; failed: number; retried: number }> {
  const fetchFn = options.fetch ?? globalThis.fetch
  const allowPrivate =
    options.allowPrivateUrls !== undefined
      ? options.allowPrivateUrls
      : options.fetch !== undefined || allowPrivateWebhookUrls()
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF_MS
  const maxAttempts = backoff.length + 1
  const due = await db
    .update(webhookDeliveries)
    .set({ nextAttemptAt: sql`now() + interval '10 minutes'` })
    .where(
      inArray(
        webhookDeliveries.id,
        db
          .select({ id: webhookDeliveries.id })
          .from(webhookDeliveries)
          .where(and(eq(webhookDeliveries.status, "pending"), sql`${webhookDeliveries.nextAttemptAt} <= now()`))
          .orderBy(asc(webhookDeliveries.nextAttemptAt))
          .limit(options.batch ?? 20)
          .for("update", { skipLocked: true })
      )
    )
    .returning()
  const tally = { delivered: 0, failed: 0, retried: 0 }
  if (!due.length) return tally

  const hooks = new Map(
    (await db.select().from(webhooks).where(inArray(webhooks.id, [...new Set(due.map((d) => d.webhookId))]))).map((w) => [w.id, w])
  )
  const events = await db.select().from(eventLog).where(inArray(eventLog.id, [...new Set(due.map((d) => d.eventId))]))
  const actors = await eventActors(db, events)
  const eventsById = new Map(events.map((e) => [e.id, e]))

  for (const delivery of due) {
    const hook = hooks.get(delivery.webhookId)
    const event = eventsById.get(delivery.eventId)
    const attempts = delivery.attempts + 1
    let responseStatus: number | null = null
    let error: string | null = null
    let blocked = false
    if (!hook || !hook.active) error = "webhook is inactive"
    else if (!event) error = "event no longer exists"
    else {
      const urlCheck = checkWebhookUrl(hook.url, { allowPrivateUrls: allowPrivate })
      if (!urlCheck.ok) {
        error = urlCheck.reason
        blocked = true
      } else {
        const body = JSON.stringify(toBordEvent(event, actors))
        try {
          if (!allowPrivate) {
            const dnsCheck = await checkResolvedWebhookHost(urlCheck.hostname, options.lookup)
            if (!dnsCheck.ok) {
              error = dnsCheck.reason
              blocked = dnsCheck.blocked
            }
          }
          if (error === null) {
            const response = await fetchFn(hook.url, {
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
              signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
              redirect: "manual",
            })
            responseStatus = response.status
            await response.body?.cancel().catch(() => {})
            if (!response.ok) error = `answered ${response.status}`
          }
        } catch (e) {
          error = e instanceof Error ? e.message : String(e)
        }
      }
    }
    const done = error === null
    const giveUp = !done && (attempts >= maxAttempts || !hook || !hook.active || !event || blocked)
    const retryDelayMs = backoff[attempts - 1] ?? 0
    await db
      .update(webhookDeliveries)
      .set({
        attempts,
        lastAttemptAt: sql`now()`,
        responseStatus,
        lastError: error,
        status: done ? "delivered" : giveUp ? "failed" : "pending",
        deliveredAt: done ? sql`now()` : null,
        nextAttemptAt: done || giveUp ? sql`now()` : sql`now() + make_interval(secs => ${retryDelayMs / 1000})`,
      })
      .where(eq(webhookDeliveries.id, delivery.id))
    if (done) tally.delivered++
    else if (giveUp) tally.failed++
    else tally.retried++
  }
  return tally
}
