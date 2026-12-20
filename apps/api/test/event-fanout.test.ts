import type { BordEvent } from "@bord/contracts"
import { eventLog, projects, users, type UserRow } from "@bord/db"
import { gt, inArray } from "drizzle-orm"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { Actor } from "../src/auth/types.ts"
import { appendEvent, eventStream, headCursor, type EventFilter } from "../src/services/events.ts"
import { startApi, type TestApi } from "./harness.ts"
import { openSse } from "./sse.ts"

const PROJECT_KEYS = ["FAN", "FNQ", "FNO"] as const
const USERNAMES = ["fanout-admin", "fanout-alice"] as const

let api: TestApi
let baseline = 0
let alice: UserRow
let actor: Actor
let project: { id: string }
let quietProject: { id: string }
let otherProject: { id: string }

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

const filter = (projectId: string): EventFilter => ({
  projectIds: [projectId],
  issueId: null,
  types: null,
  userId: null,
  isAdmin: false,
})

const open = (projectId: string, start: number, options?: Parameters<typeof eventStream>[3]) =>
  openSse(eventStream(api.db, filter(projectId), start, options))

async function appendBatch(ids: number[], count: number, type: "issue.created" | "issue.updated" = "issue.created") {
  await api.db.transaction(async (tx) => {
    for (let i = 0; i < count; i++) {
      ids.push(await appendEvent(tx, { type, actor, projectId: project.id, data: {} }))
    }
  })
}

beforeAll(async () => {
  api = await startApi()
  baseline = await headCursor(api.db)
  const admin = await api.user("fanout-admin", "admin")
  alice = await api.user("fanout-alice")
  actor = { kind: "user", user: alice }
  project = await api.as(admin).projects.create({ key: "FAN", name: "Fanout" })
  quietProject = await api.as(admin).projects.create({ key: "FNQ", name: "Fanout quiet" })
  otherProject = await api.as(admin).projects.create({ key: "FNO", name: "Fanout other" })
})

afterAll(async () => {
  if (!api) return
  await api.db.delete(eventLog).where(gt(eventLog.id, baseline))
  await api.db.delete(projects).where(inArray(projects.key, [...PROJECT_KEYS]))
  await api.db.delete(users).where(inArray(users.username, [...USERNAMES]))
  await api.stop()
})

describe("event fan-out", () => {
  it("shares idle polls and committed batch reads across same-start subscribers", async () => {
    const start = await headCursor(api.db)
    const streams: ReturnType<typeof openSse>[] = []
    const spy = vi.spyOn(api.db, "select")
    try {
      const matching = Array.from({ length: 12 }, () => open(project.id, start, { pollMs: 100, heartbeatMs: 60_000 }))
      const quiet = Array.from({ length: 4 }, () => open(quietProject.id, start, { pollMs: 100, heartbeatMs: 60_000 }))
      streams.push(...matching, ...quiet)
      await Promise.all(streams.map((s) => s.comment("connected")))

      await delay(320)
      // Per-stream polling would issue at least 16 initial reads plus ~3 rounds.
      expect(spy.mock.calls.length).toBeGreaterThan(0)
      expect(spy.mock.calls.length).toBeLessThanOrEqual(28)

      spy.mockClear()
      const ids: number[] = []
      await appendBatch(ids, 8)
      const results = await Promise.all(matching.map((s) => s.events(8)))
      for (const evs of results) {
        expect(evs.map((e) => Number(e.cursor))).toEqual(ids)
        expect(evs[0]!.actor).toMatchObject({ kind: "user", username: alice.username })
      }
      // One event_log read plus actor resolution per shared scan, not per subscriber.
      expect(spy.mock.calls.length).toBeGreaterThan(0)
      expect(spy.mock.calls.length).toBeLessThanOrEqual(8)
      for (const r of await Promise.all(quiet.map((s) => s.result(250)))) expect(r.kind).toBe("timeout")
    } finally {
      await Promise.all(streams.map((s) => s.cancel()))
      spy.mockRestore()
    }
  })

  it("advances past a full batch of unmatched rows to the next matching event", async () => {
    const start = await headCursor(api.db)
    const stream = open(project.id, start, { pollMs: 40, heartbeatMs: 60_000 })
    try {
      await stream.comment("connected")
      await api.db.insert(eventLog).values(
        Array.from({ length: 205 }, () => ({ type: "issue.created", projectId: otherProject.id, data: {} }))
      )
      const id = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
      const event = await stream.next(3_000)
      expect(event).toMatchObject({ cursor: String(id), projectId: project.id })
      expect((await stream.result(150)).kind).toBe("timeout")
    } finally {
      await stream.cancel()
    }
  })

  it("polls for a silent direct insert after the initial scan", async () => {
    const start = await headCursor(api.db)
    const markerId = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
    const stream = open(project.id, start, { pollMs: 40, heartbeatMs: 60_000 })
    try {
      expect((await stream.next(2_000))?.cursor).toBe(String(markerId))
      const [row] = await api.db
        .insert(eventLog)
        .values({ type: "issue.created", actorUserId: alice.id, projectId: project.id, data: {} })
        .returning({ id: eventLog.id })
      expect(await stream.next(2_500)).toMatchObject({
        cursor: String(row!.id),
        type: "issue.created",
        projectId: project.id,
        actor: { kind: "user", username: alice.username },
      })
    } finally {
      await stream.cancel()
    }
  })

  it("stops reads and heartbeats after cancel or abort without dropping peers", async () => {
    const start = await headCursor(api.db)
    const spy = vi.spyOn(api.db, "select")
    const controller = new AbortController()
    const streams: ReturnType<typeof openSse>[] = []
    let beatsA = 0
    let beatsB = 0
    const a = open(project.id, start, {
      pollMs: 25,
      heartbeatMs: 30,
      signal: controller.signal,
      stillAllowed: async () => (beatsA++, true),
    })
    const b = open(project.id, start, {
      pollMs: 25,
      heartbeatMs: 30,
      stillAllowed: async () => (beatsB++, true),
    })
    streams.push(a, b)
    try {
      await Promise.all([a.comment("connected"), b.comment("connected")])
      await vi.waitFor(() => expect([beatsA > 0, beatsB > 0]).toEqual([true, true]), { timeout: 2_000, interval: 10 })

      controller.abort()
      await a.closed(2_000)
      await delay(50)
      const beatsA0 = beatsA

      const id = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
      expect((await b.next(2_000))?.cursor).toBe(String(id))

      await b.cancel()
      await delay(50)
      const beatsB0 = beatsB
      const reads0 = spy.mock.calls.length
      await delay(250)
      expect(beatsA).toBe(beatsA0)
      expect(beatsB).toBe(beatsB0)
      expect(spy.mock.calls.length).toBe(reads0)

      const unread = open(project.id, start, { pollMs: 25, heartbeatMs: 30 })
      streams.push(unread)
      await unread.cancel()
      await delay(50)
      const reads1 = spy.mock.calls.length
      await delay(200)
      expect(spy.mock.calls.length).toBe(reads1)
    } finally {
      await Promise.all(streams.map((s) => s.cancel()))
      spy.mockRestore()
    }
  })

  it("replays more than 200 ordered events while live inserts and a fast client overlap", async () => {
    const start = await headCursor(api.db)
    const historical = await api.db
      .insert(eventLog)
      .values(
        Array.from({ length: 230 }, () => ({ type: "issue.created", actorUserId: alice.id, projectId: project.id, data: {} }))
      )
      .returning({ id: eventLog.id })
    const historicalIds = historical.map((r) => r.id).sort((a, b) => a - b)
    const fast = open(project.id, historicalIds.at(-1)!, { pollMs: 40, heartbeatMs: 60_000 })
    const replay = open(project.id, start, { pollMs: 40, heartbeatMs: 60_000 })
    const resumed = open(project.id, historicalIds[99]!, { pollMs: 40, heartbeatMs: 60_000 })
    const streams = [fast, replay, resumed]
    try {
      await Promise.all(streams.map((s) => s.comment("connected")))
      const prefix = await replay.events(20)
      expect(prefix.map((e) => Number(e.cursor))).toEqual(historicalIds.slice(0, 20))

      const liveIds: number[] = []
      await appendBatch(liveIds, 5, "issue.updated")
      const [fastEvents, replayRest, resumedEvents] = await Promise.all([
        fast.events(5),
        replay.events(230 - 20 + 5, 5_000),
        resumed.events(130 + 5, 5_000),
      ])
      expect(fastEvents.map((e) => Number(e.cursor))).toEqual(liveIds)
      expect([...prefix, ...replayRest].map((e) => Number(e.cursor))).toEqual([...historicalIds, ...liveIds])
      expect(resumedEvents.map((e) => Number(e.cursor))).toEqual([...historicalIds.slice(100), ...liveIds])
      expect(replayRest.at(-1)!.actor).toMatchObject({ kind: "user", username: alice.username })
    } finally {
      await Promise.all(streams.map((s) => s.cancel()))
    }
  })

  it("does not let a subscriber ahead of the head starve other clients", async () => {
    const head = await headCursor(api.db)
    const ahead = open(project.id, head + 1_000_000, { pollMs: 40, heartbeatMs: 60_000 })
    const live = open(project.id, head, { pollMs: 40, heartbeatMs: 60_000 })
    const streams = [ahead, live]
    try {
      await Promise.all(streams.map((s) => s.comment("connected")))
      const id = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
      expect((await live.next(2_000))?.cursor).toBe(String(id))
      expect((await ahead.result(200)).kind).toBe("timeout")
    } finally {
      await Promise.all(streams.map((s) => s.cancel()))
    }
  })

  it("does not scan skipped history for a fresh head subscriber after idle eviction", async () => {
    const start = await headCursor(api.db)
    const old = open(project.id, start, { pollMs: 60_000, heartbeatMs: 60_000 })
    try {
      await old.comment("connected")
      const marker = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
      expect((await old.next(2_000))?.cursor).toBe(String(marker))
    } finally {
      await old.cancel()
    }
    await delay(50)

    await api.db.insert(eventLog).values(
      Array.from({ length: 2000 }, () => ({ type: "issue.created", projectId: project.id, data: {} }))
    )
    const newHead = await headCursor(api.db)
    const spy = vi.spyOn(api.db, "select")
    const fresh = open(project.id, newHead, { pollMs: 500, heartbeatMs: 60_000 })
    try {
      await fresh.comment("connected")
      const nextId = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
      expect((await fresh.next(3_000))?.cursor).toBe(String(nextId))
      expect(spy.mock.calls.length).toBeLessThanOrEqual(6)
    } finally {
      await fresh.cancel()
      spy.mockRestore()
    }
  })

  it("bounds slow-reader buffering and resumes from the last consumed cursor", async () => {
    const start = await headCursor(api.db)
    const active = open(project.id, start, { pollMs: 30, heartbeatMs: 60_000 })
    const streams: ReturnType<typeof openSse>[] = [active]
    let enqueueSpy: ReturnType<typeof vi.spyOn> | undefined
    try {
      await active.comment("connected")
      let slowController: unknown
      let recording = false
      let burstBytes = 0
      let burstEvents = 0
      const enqueue = ReadableStreamDefaultController.prototype.enqueue
      enqueueSpy = vi.spyOn(ReadableStreamDefaultController.prototype, "enqueue").mockImplementation(function (
        this: ReadableStreamDefaultController,
        chunk: unknown
      ) {
        const encoded = chunk instanceof Uint8Array ? chunk : new TextEncoder().encode(String(chunk))
        if (slowController === undefined) {
          if (new TextDecoder().decode(encoded).includes(": connected")) slowController = this
        } else if (recording && this === slowController) {
          burstBytes += encoded.byteLength
          burstEvents += new TextDecoder()
            .decode(encoded)
            .split("\n")
            .filter((line) => line.startsWith("data: ")).length
        }
        return enqueue.call(this, chunk as never)
      })

      const slow = open(project.id, start, { pollMs: 30, heartbeatMs: 60_000, maxBufferedBytes: 2048 })
      streams.push(slow)
      await slow.comment("connected")
      expect(slowController).toBeDefined()

      const firstIds: number[] = []
      await appendBatch(firstIds, 2)
      const [activeFirst, slowFirst] = await Promise.all([active.events(2), slow.events(2)])
      expect(activeFirst.map((e) => Number(e.cursor))).toEqual(firstIds)
      expect(slowFirst.map((e) => Number(e.cursor))).toEqual(firstIds)

      recording = true
      const bulkIds: number[] = []
      await appendBatch(bulkIds, 40)
      expect((await active.events(40)).map((e) => Number(e.cursor))).toEqual(bulkIds)
      await delay(100)
      recording = false
      expect(burstBytes).toBeGreaterThan(0)
      expect(burstBytes).toBeLessThanOrEqual(2048)
      expect(burstEvents).toBeLessThan(40)

      // Either the slow stream resumes on pull or cleanly disconnects; recover from the last consumed cursor.
      await delay(100)
      const consumed: BordEvent[] = [...slowFirst]
      let recovered: ReturnType<typeof openSse> | undefined
      const deadline = Date.now() + 5_000
      while (consumed.length < 42 && Date.now() < deadline) {
        const r = await slow.result(Math.min(800, Math.max(0, deadline - Date.now())))
        if (r.kind !== "event") break
        consumed.push(r.event)
      }
      if (consumed.length < 42) {
        const last = consumed.at(-1)!
        await slow.cancel()
        recovered = open(project.id, Number(last.cursor), { pollMs: 30, heartbeatMs: 60_000 })
        streams.push(recovered)
        await recovered.comment("connected")
        consumed.push(...(await recovered.events(42 - consumed.length)))
      }
      expect(consumed.map((e) => Number(e.cursor))).toEqual([...firstIds, ...bulkIds])

      const lastConsumed = Number(consumed.at(-1)!.cursor)
      await slow.cancel()
      await recovered?.cancel()
      const resumed = open(project.id, lastConsumed, { pollMs: 30, heartbeatMs: 60_000 })
      streams.push(resumed)
      await resumed.comment("connected")
      const finalId = await appendEvent(api.db, { type: "issue.created", actor, projectId: project.id, data: {} })
      const [activeFinal, resumedFinal] = await Promise.all([active.events(1), resumed.events(1)])
      expect(activeFinal.map((e) => Number(e.cursor))).toEqual([finalId])
      expect(resumedFinal.map((e) => Number(e.cursor))).toEqual([finalId])
      expect((await resumed.result(150)).kind).toBe("timeout")
    } finally {
      enqueueSpy?.mockRestore()
      await Promise.all(streams.map((s) => s.cancel()))
    }
  })
})
