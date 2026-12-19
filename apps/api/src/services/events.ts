import type { BordEvent, BordEventData, BordEventType } from "@bord/contracts"
import { type Db, type EventLogRow, eventLog, type Tx, users } from "@bord/db"
import { and, asc, eq, gt, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorColumns, actorRef } from "./actors.ts"

/** Postgres NOTIFY channel: pinged (empty payload) on commit of every append. */
export const EVENTS_CHANNEL = "bord_events"

/**
 * Appends to the event_log outbox, in the caller's transaction. The SSE route
 * (`GET /api/v1/events`) and the worker's webhook delivery read from it.
 * `data` is BordEvent.data: give `changes` for edits, `mentions` for comments.
 * A NOTIFY goes out with it, which Postgres delivers only if it commits.
 */
export async function appendEvent(
  db: Db | Tx,
  event: {
    type: BordEventType
    actor?: Actor | null
    /** Instead of `actor`, when only the stored columns are known (the worker). */
    actorColumns?: { userId: string; agentName: string | null } | null
    projectId?: string | null
    issueId?: string | null
    messageId?: string | null
    userId?: string | null
    data?: BordEventData
  }
): Promise<number> {
  const who = event.actor ? actorColumns(event.actor) : (event.actorColumns ?? null)
  const [row] = await db
    .insert(eventLog)
    .values({
      type: event.type,
      actorUserId: who?.userId ?? null,
      actorAgentName: who?.agentName ?? null,
      projectId: event.projectId ?? null,
      issueId: event.issueId ?? null,
      messageId: event.messageId ?? null,
      userId: event.userId ?? null,
      data: event.data ?? {},
    })
    .returning({ id: eventLog.id })
  await db.execute(sql`select pg_notify(${EVENTS_CHANNEL}, '')`)
  return row!.id
}

/** event_log rows → BordEvents, resolving actors in one query. */
export async function toBordEvents(db: Db, rows: EventLogRow[]): Promise<BordEvent[]> {
  const ids = [...new Set(rows.flatMap((r) => (r.actorUserId ? [r.actorUserId] : [])))]
  const found = ids.length ? await db.select().from(users).where(inArray(users.id, ids)) : []
  const byId = new Map(found.map((u) => [u.id, u]))
  return rows.map((row) => {
    const user = row.actorUserId ? byId.get(row.actorUserId) : undefined
    return {
      cursor: String(row.id),
      type: row.type as BordEventType,
      at: row.at.toISOString(),
      actor: user ? actorRef(user, row.actorAgentName ? { id: null, name: row.actorAgentName } : null) : null,
      projectId: row.projectId,
      issueId: row.issueId,
      messageId: row.messageId,
      userId: row.userId,
      data: (row.data ?? {}) as BordEventData,
    }
  })
}

/** What a subscriber may see and asked for. */
export type EventFilter = {
  /** null: every project. */
  projectIds: string[] | null
  issueId: string | null
  types: BordEventType[] | null
  /** The person whose per-user events (inbox, own agent keys) this stream may carry; null for none. */
  userId: string | null
  /** Admins see webhook.changed and every user's agent_key.changed. */
  isAdmin?: boolean
}

export function eventWhere(filter: EventFilter, after: number): SQL {
  const where: (SQL | undefined)[] = [gt(eventLog.id, after)]
  if (filter.projectIds) where.push(inArray(eventLog.projectId, filter.projectIds))
  if (filter.issueId) where.push(eq(eventLog.issueId, filter.issueId))
  if (filter.types) where.push(inArray(eventLog.type, filter.types))
  if (filter.isAdmin) {
    // Admins see webhook.changed and every user's agent_key.changed; other per-user events (inbox) stay per-user.
    where.push(
      or(
        isNull(eventLog.userId),
        eq(eventLog.type, "agent_key.changed"),
        filter.userId ? eq(eventLog.userId, filter.userId) : undefined
      )
    )
  } else {
    where.push(ne(eventLog.type, "webhook.changed"))
    if (filter.userId) {
      where.push(
        or(
          and(isNull(eventLog.userId), ne(eventLog.type, "agent_key.changed")),
          eq(eventLog.userId, filter.userId)
        )
      )
    } else {
      where.push(isNull(eventLog.userId), ne(eventLog.type, "agent_key.changed"))
    }
  }
  return and(...where)!
}

export async function readEvents(db: Db, filter: EventFilter, after: number, limit = 200) {
  const rows = await db.select().from(eventLog).where(eventWhere(filter, after)).orderBy(asc(eventLog.id)).limit(limit)
  return toBordEvents(db, rows)
}

/** The newest cursor in the log (0 when empty). */
export async function headCursor(db: Db): Promise<number> {
  const [row] = await db.select({ id: sql<string | null>`max(${eventLog.id})` }).from(eventLog)
  return row?.id ? Number(row.id) : 0
}

/**
 * Wakes SSE streams when an event commits. One LISTEN connection per pool,
 * opened on the first subscriber. Streams also poll on a timer, so events from
 * writers that don't NOTIFY still arrive, only later.
 */
class EventHub {
  readonly #listeners = new Set<() => void>()
  #listening: Promise<unknown> | null = null
  readonly #db: Db

  constructor(db: Db) {
    this.#db = db
  }

  subscribe(wake: () => void): () => void {
    this.#listeners.add(wake)
    this.#listening ??= this.#db.$client
      .listen(EVENTS_CHANNEL, () => {
        for (const listener of this.#listeners) listener()
      })
      .catch(() => {
        // Polling still delivers; try LISTEN again on the next subscriber.
        this.#listening = null
      })
    return () => this.#listeners.delete(wake)
  }
}

const hubs = new WeakMap<Db, EventHub>()
export function eventHub(db: Db): EventHub {
  let hub = hubs.get(db)
  if (!hub) hubs.set(db, (hub = new EventHub(db)))
  return hub
}

/**
 * The SSE response: `: connected`, then each matching event as
 * `id: <cursor>` / `event: <type>` / `data: <BordEvent>`, and `: ping` every
 * `heartbeatMs`. Ends when the client goes away, or when `stillAllowed`
 * (checked on each heartbeat) answers false: a person deactivated mid-stream,
 * or an agent key revoked, stops receiving events.
 */
export function eventStream(
  db: Db,
  filter: EventFilter,
  start: number,
  options: {
    signal?: AbortSignal
    pollMs?: number
    heartbeatMs?: number
    stillAllowed?: () => Promise<boolean>
  } = {}
): Response {
  const pollMs = options.pollMs ?? 2_000
  const heartbeatMs = options.heartbeatMs ?? 15_000
  const encoder = new TextEncoder()
  let cursor = start
  let closed = false
  let wake: (() => void) | null = null
  let unsubscribe = () => {}
  let heartbeat: ReturnType<typeof setInterval> | undefined

  const stop = () => {
    if (closed) return
    closed = true
    unsubscribe()
    clearInterval(heartbeat)
    wake?.()
  }
  options.signal?.addEventListener("abort", stop, { once: true })

  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          stop()
        }
      }
      let pending = false
      unsubscribe = eventHub(db).subscribe(() => {
        pending = true
        wake?.()
      })
      const stillAllowed = options.stillAllowed
      heartbeat = setInterval(() => {
        if (!stillAllowed) return send(": ping\n\n")
        void stillAllowed().then(
          (ok) => (ok ? send(": ping\n\n") : stop()),
          () => send(": ping\n\n") // a failed check isn't a refusal
        )
      }, heartbeatMs)
      send(`retry: 3000\n: connected\n\n`)

      void (async () => {
        try {
          while (!closed) {
            pending = false
            const events = await readEvents(db, filter, cursor)
            for (const event of events) {
              send(`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
              cursor = Number(event.cursor)
            }
            if (events.length === 200 || pending) continue
            await new Promise<void>((resolve) => {
              const timer = setTimeout(done, pollMs)
              function done() {
                clearTimeout(timer)
                wake = null
                resolve()
              }
              wake = done
            })
          }
        } catch (error) {
          if (!closed) console.error("event stream failed", error)
        } finally {
          stop()
          try {
            controller.close()
          } catch {}
        }
      })()
    },
    cancel() {
      stop()
    },
  })

  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  })
}
