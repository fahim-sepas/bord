import type { BordEvent, BordEventData, BordEventType } from "@bord/contracts"
import { type Db, type EventLogRow, eventLog, type Tx, users } from "@bord/db"
import { and, asc, eq, gt, inArray, isNull, lte, ne, or, type SQL, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorColumns, actorRef } from "./actors.ts"
import { eventVisible } from "./event-visibility.ts"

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

const BATCH = 200
const DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024
const encoder = new TextEncoder()
const CONNECTED_FRAME = encoder.encode("retry: 3000\n: connected\n\n")
const PING_FRAME = encoder.encode(": ping\n\n")

function encodeEvent(event: BordEvent): Uint8Array {
  return encoder.encode(`id: ${event.cursor}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
}

/** Let readers drain between events so a burst does not disconnect them all. */
function yieldTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(() => resolve()))
}

/** Durable, filtered catch-up bounded by a shared scan position. */
async function readEventsThrough(
  db: Db,
  filter: EventFilter,
  after: number,
  through: number,
  limit = BATCH
): Promise<BordEvent[]> {
  const rows = await db
    .select()
    .from(eventLog)
    .where(and(eventWhere(filter, after), lte(eventLog.id, through)))
    .orderBy(asc(eventLog.id))
    .limit(limit)
  return toBordEvents(db, rows)
}

class EventStreamClient {
  readonly filter: EventFilter
  readonly pollMs: number
  readonly maxBufferedBytes: number
  cursor: number
  closed = false
  live = false
  readonly #feed: EventFeed
  readonly #heartbeatMs: number
  readonly #stillAllowed: (() => Promise<boolean>) | undefined
  readonly #signal: AbortSignal | undefined
  readonly #onAbort = () => this.stop()
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null
  #heartbeat: ReturnType<typeof setInterval> | null = null
  #authPending = false
  #replaying = false

  constructor(
    feed: EventFeed,
    filter: EventFilter,
    start: number,
    options: {
      pollMs: number
      heartbeatMs: number
      maxBufferedBytes: number
      signal?: AbortSignal
      stillAllowed?: () => Promise<boolean>
    }
  ) {
    this.#feed = feed
    this.filter = filter
    this.cursor = start
    this.pollMs = options.pollMs
    this.#heartbeatMs = options.heartbeatMs
    this.maxBufferedBytes = options.maxBufferedBytes
    this.#signal = options.signal
    this.#stillAllowed = options.stillAllowed
  }

  start(controller: ReadableStreamDefaultController<Uint8Array>) {
    this.#controller = controller
    this.#signal?.addEventListener("abort", this.#onAbort, { once: true })
    try {
      controller.enqueue(CONNECTED_FRAME)
    } catch {
      this.stop()
      return
    }
    this.#heartbeat = setInterval(() => this.#beat(), this.#heartbeatMs)
    this.#feed.add(this)
  }

  pull() {
    this.resume()
  }

  cancel() {
    this.stop()
  }

  stop() {
    if (this.closed) return
    this.closed = true
    this.live = false
    this.#signal?.removeEventListener("abort", this.#onAbort)
    if (this.#heartbeat !== null) {
      clearInterval(this.#heartbeat)
      this.#heartbeat = null
    }
    this.#feed.remove(this)
    try {
      this.#controller?.close()
    } catch {}
  }

  advance(id: number) {
    if (!this.closed && id > this.cursor) this.cursor = id
  }

  offer(frame: Uint8Array, id: number): boolean {
    if (this.closed) return false
    if (!this.#write(frame)) {
      this.demote()
      return false
    }
    this.cursor = id
    return true
  }

  attachLive() {
    if (this.closed || this.live) return
    this.live = true
    this.#feed.addLive(this)
  }

  demote() {
    if (!this.live) return
    this.live = false
    this.#feed.detachLive(this)
  }

  #write(bytes: Uint8Array): boolean {
    const controller = this.#controller
    if (this.closed || !controller) return false
    const desired = controller.desiredSize
    if (desired === null || desired <= 0) return false
    if (bytes.byteLength > this.maxBufferedBytes) {
      // Only a single oversized event, into an otherwise empty queue.
      if (desired < this.maxBufferedBytes) return false
    } else if (bytes.byteLength > desired) {
      return false
    }
    try {
      controller.enqueue(bytes)
      return true
    } catch {
      this.stop()
      return false
    }
  }

  #beat() {
    if (this.closed) return
    const ping = () => {
      if (this.closed) return
      if (!this.#write(PING_FRAME)) this.demote()
    }
    if (!this.#stillAllowed) {
      ping()
      return
    }
    if (this.#authPending) return
    this.#authPending = true
    const check = this.#stillAllowed
    void (async () => {
      try {
        return await check()
      } catch {
        return true // a failed check isn't a refusal
      }
    })().then((ok) => {
      this.#authPending = false
      if (this.closed) return
      if (!ok) {
        this.stop()
        return
      }
      ping()
    })
  }

  resume() {
    if (this.closed || this.live || this.#replaying) return
    const desired = this.#controller?.desiredSize
    // Start replay only into an empty queue, so a frame that doesn't fit
    // waits for a pull instead of re-reading the same page on every read.
    if (desired === null || desired === undefined || desired < this.maxBufferedBytes) return
    void this.#catchUp()
  }

  async #catchUp() {
    if (this.#replaying || this.closed || this.live) return
    this.#replaying = true
    try {
      while (!this.closed && !this.live) {
        const boundary = this.#feed.scanCursor
        if (boundary === null) return
        if (this.cursor >= boundary) {
          this.attachLive()
          return
        }
        const desired = this.#controller?.desiredSize
        if (desired === null || desired === undefined || desired < this.maxBufferedBytes) return
        const events = await readEventsThrough(this.#feed.db, this.filter, this.cursor, boundary)
        if (this.closed || this.live) return
        if (events.length === 0) {
          // No matching rows up to the scan position: advance past them.
          this.cursor = Math.max(this.cursor, boundary)
          continue
        }
        for (const event of events) {
          if (this.closed || this.live) return
          const id = Number(event.cursor)
          if (id <= this.cursor) continue
          if (!this.#write(encodeEvent(event))) {
            this.demote()
            return
          }
          this.cursor = id
          await yieldTurn()
        }
        if (events.length < BATCH) this.cursor = Math.max(this.cursor, boundary)
      }
    } catch (error) {
      if (!this.closed) {
        console.error("event stream failed", error)
        this.stop()
      }
    } finally {
      this.#replaying = false
    }
  }
}

/**
 * One ordered reader per pool. Notifications and every subscriber's poll
 * timeout coalesce into a single-flight pump that reads ascending batches from
 * the shared scan position, converts/encodes each event once and fans out to
 * attached live clients. Late clients behind the scan position replay
 * through isolated durable reads, then attach atomically once caught up.
 * The shared scan starts at the real head, sharing at most one recent batch
 * of history across clients: live/head-only readers never wait behind an
 * ancient replay, at the cost of duplicate replay reads for old cursors.
 */
class EventFeed {
  readonly db: Db
  readonly #onIdle: () => void
  readonly #clients = new Set<EventStreamClient>()
  readonly #live = new Set<EventStreamClient>()
  readonly #pollCounts = new Map<number, number>()
  #minPoll = Infinity
  #scanCursor: number | null = null
  #pumping = false
  #scheduled = false
  #dirty = false
  #timer: ReturnType<typeof setTimeout> | null = null
  #timerMs = Infinity
  #timerQueued = false
  #hubUnsub: (() => void) | null = null

  constructor(db: Db, onIdle: () => void) {
    this.db = db
    this.#onIdle = onIdle
  }

  get scanCursor() {
    return this.#scanCursor
  }

  add(client: EventStreamClient) {
    this.#clients.add(client)
    this.#hubUnsub ??= eventHub(this.db).subscribe(() => this.#wake())
    if (this.#scanCursor === null || client.cursor >= this.#scanCursor) client.attachLive()
    else client.resume()
  }

  remove(client: EventStreamClient) {
    this.#clients.delete(client)
    this.detachLive(client)
    if (this.#clients.size === 0) {
      this.#clearTimer()
      this.#pollCounts.clear()
      this.#minPoll = Infinity
      this.#dirty = false
      this.#hubUnsub?.()
      this.#hubUnsub = null
      this.#onIdle()
    }
  }

  addLive(client: EventStreamClient) {
    if (this.#live.has(client)) return
    this.#live.add(client)
    const count = this.#pollCounts.get(client.pollMs) ?? 0
    this.#pollCounts.set(client.pollMs, count + 1)
    if (client.pollMs < this.#minPoll) {
      this.#minPoll = client.pollMs
      this.#syncTimer()
    } else if (this.#timer === null) {
      this.#syncTimer()
    }
    this.#wake()
  }

  detachLive(client: EventStreamClient) {
    if (!this.#live.delete(client)) return
    const count = this.#pollCounts.get(client.pollMs)
    if (count !== undefined) {
      if (count > 1) {
        this.#pollCounts.set(client.pollMs, count - 1)
      } else {
        this.#pollCounts.delete(client.pollMs)
        if (this.#pollCounts.size === 0) {
          this.#minPoll = Infinity
          this.#clearTimer()
        } else if (client.pollMs === this.#minPoll) {
          this.#queueTimerRecompute()
        }
      }
    }
  }

  #queueTimerRecompute() {
    if (this.#timerQueued) return
    this.#timerQueued = true
    queueMicrotask(() => {
      this.#timerQueued = false
      let min = Infinity
      for (const pollMs of this.#pollCounts.keys()) min = Math.min(min, pollMs)
      this.#minPoll = min
      this.#syncTimer()
    })
  }

  #wake() {
    if (this.#live.size === 0) return
    this.#dirty = true
    if (this.#pumping || this.#scheduled) return
    this.#scheduled = true
    queueMicrotask(() => {
      this.#scheduled = false
      void this.#run()
    })
  }

  async #run() {
    if (this.#pumping) return
    this.#pumping = true
    try {
      while (this.#dirty) {
        this.#dirty = false
        if (this.#live.size === 0) break
        const more = await this.#tick()
        if (more) this.#dirty = true
      }
    } catch (error) {
      console.error("event feed failed", error)
    } finally {
      this.#pumping = false
      this.#syncTimer()
      if (this.#dirty && this.#live.size > 0) this.#wake()
    }
  }

  async #tick(): Promise<boolean> {
    if (this.#scanCursor === null) {
      const head = await headCursor(this.db)
      if (this.#live.size === 0) return false
      let scanFrom = head
      for (const client of this.#live) {
        if (client.cursor <= head && head - client.cursor <= BATCH && client.cursor < scanFrom) {
          scanFrom = client.cursor
        }
      }
      this.#scanCursor = scanFrom
      for (const client of [...this.#live]) {
        if (client.cursor < scanFrom) {
          client.demote()
          client.resume()
        }
      }
      if (this.#live.size === 0) return false
    }
    const after = this.#scanCursor
    const rows = await this.db
      .select()
      .from(eventLog)
      .where(gt(eventLog.id, after))
      .orderBy(asc(eventLog.id))
      .limit(BATCH)
    if (this.#live.size === 0) return false
    if (rows.length === 0) return false
    const events = await toBordEvents(this.db, rows)
    if (this.#live.size === 0) return false
    for (const event of events) {
      if (this.#live.size === 0) return false
      const id = Number(event.cursor)
      let frame: Uint8Array | undefined
      for (const client of this.#live) {
        if (client.closed) {
          this.detachLive(client)
          continue
        }
        if (id <= client.cursor) continue
        if (!eventVisible(client.filter, event)) {
          client.advance(id)
          continue
        }
        frame ??= encodeEvent(event)
        client.offer(frame, id)
      }
      this.#scanCursor = id
      await yieldTurn()
    }
    return rows.length === BATCH
  }

  #syncTimer() {
    const min = this.#minPoll
    if (min === Infinity) {
      this.#clearTimer()
      return
    }
    if (this.#timer !== null && this.#timerMs === min) return
    this.#clearTimer()
    this.#timerMs = min
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#timerMs = Infinity
      this.#wake()
    }, min)
  }

  #clearTimer() {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    this.#timerMs = Infinity
  }
}

const feeds = new WeakMap<Db, EventFeed>()
function eventFeed(db: Db): EventFeed {
  let feed = feeds.get(db)
  if (!feed) {
    const created = new EventFeed(db, () => {
      if (feeds.get(db) === created) feeds.delete(db)
    })
    feeds.set(db, created)
    feed = created
  }
  return feed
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
    maxBufferedBytes?: number
  } = {}
): Response {
  const pollMs = Math.max(1, options.pollMs ?? 2_000)
  const heartbeatMs = Math.max(1, options.heartbeatMs ?? 15_000)
  const maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES)
  const signal = options.signal
  let client: EventStreamClient | null = null

  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        if (signal?.aborted) {
          try {
            controller.close()
          } catch {}
          return
        }
        client = new EventStreamClient(eventFeed(db), filter, start, {
          pollMs,
          heartbeatMs,
          maxBufferedBytes,
          signal,
          stillAllowed: options.stillAllowed,
        })
        client.start(controller)
      },
      pull() {
        client?.pull()
      },
      cancel() {
        client?.cancel()
      },
    },
    new ByteLengthQueuingStrategy({ highWaterMark: maxBufferedBytes })
  )

  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  })
}
