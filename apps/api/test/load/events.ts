import assert from "node:assert/strict"
import type { BordEventType } from "@bord/contracts"
import { eventLog, type UserRow } from "@bord/db"
import type { Actor } from "../../src/auth/types.ts"
import { appendEvent, eventStream, headCursor, type EventFilter } from "../../src/services/events.ts"
import type { TestApi } from "../harness.ts"
import { openSse } from "../sse.ts"

const PROJECT_KEYS = ["LDVE", "LDVQ", "LDVO"] as const
const USERNAMES = ["loadeventsadmin", "loadeventsalice"] as const
const FULL_CLIENTS = 24
const FILTERED_CLIENTS = 3
const QUIET_CLIENTS = 4
// 24 full + 3 type-filtered + 4 quiet + 1 slow paused = 32 subscribers.
const SUBSCRIBERS = FULL_CLIENTS + FILTERED_CLIENTS + QUIET_CLIENTS + 1
const PUBLISH_BATCHES = [20, 40, 60, 80, 100, 120] as const
const OTHER_PER_BATCH = 2
const POLL_MS = 120
const HEARTBEAT_MS = 60_000
const SLOW_MAX_BUFFERED_BYTES = 2048
const SLOW_PREFIX = 12

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

type LoadClient = {
  name: string
  sse: ReturnType<typeof openSse>
  received: number[]
  cancelled: boolean
}

const filterFor = (projectId: string, types: BordEventType[] | null = null): EventFilter => ({
  projectIds: [projectId],
  issueId: null,
  types,
  userId: null,
  isAdmin: false,
})

const round = (value: number, digits = 3) => Number(value.toFixed(digits))

export async function runEventLoad(api: TestApi): Promise<Record<string, unknown>> {
  const admin: UserRow = await api.user(USERNAMES[0], "admin")
  const alice: UserRow = await api.user(USERNAMES[1])
  const actor: Actor = { kind: "user", user: alice }
  const project = await api.as(admin).projects.create({ key: PROJECT_KEYS[0], name: "Load events" })
  const quietProject = await api.as(admin).projects.create({ key: PROJECT_KEYS[1], name: "Load events quiet" })
  const otherProject = await api.as(admin).projects.create({ key: PROJECT_KEYS[2], name: "Load events other" })

  // Open streams at the real head; no history fixture is read before this point.
  const start = await headCursor(api.db)

  const target = api.db as unknown as { select: (...args: never[]) => unknown }
  const originalSelect = target.select
  let selectCount = 0
  target.select = function (this: unknown, ...args: never[]) {
    selectCount++
    return originalSelect.apply(this, args)
  }

  const clients: LoadClient[] = []
  const checkpoints: Record<string, number> = {}
  const perBatchSelects: number[] = []
  try {
    const openClient = (
      name: string,
      projectId: string,
      options: Parameters<typeof eventStream>[3] = {},
      types: BordEventType[] | null = null,
      startCursor = start
    ): LoadClient => {
      const sse = openSse(
        eventStream(api.db, filterFor(projectId, types), startCursor, {
          pollMs: POLL_MS,
          heartbeatMs: HEARTBEAT_MS,
          ...options,
        })
      )
      const client: LoadClient = { name, sse, received: [], cancelled: false }
      clients.push(client)
      return client
    }

    const fullClients = Array.from({ length: FULL_CLIENTS }, (_, index) =>
      openClient(`full-${index}`, project.id)
    )
    const filteredClients = Array.from({ length: FILTERED_CLIENTS }, (_, index) =>
      openClient(`filtered-${index}`, project.id, {}, ["issue.updated"])
    )
    const quietClients = Array.from({ length: QUIET_CLIENTS }, (_, index) =>
      openClient(`quiet-${index}`, quietProject.id)
    )
    const slowClient = openClient("slow-paused", project.id, {
      maxBufferedBytes: SLOW_MAX_BUFFERED_BYTES,
    })

    await Promise.all(clients.map((client) => client.sse.comment("connected", 5_000)))
    // Let initial head/first-scan selects settle before counting publications.
    await delay(200)
    checkpoints.afterConnect = selectCount

    const consume = async (group: LoadClient[], ids: number[], timeoutMs = 20_000) => {
      if (ids.length === 0) return
      const delivered = await Promise.all(group.map((client) => client.sse.events(ids.length, timeoutMs)))
      delivered.forEach((events, index) => {
        const client = group[index]!
        assert.deepEqual(
          events.map((event) => Number(event.cursor)),
          ids,
          `${client.name}: delivered event ids differ from expected ordered ids`
        )
        for (const event of events) {
          assert.equal(event.projectId, project.id, `${client.name}: event from unexpected project`)
          if (client.name.startsWith("filtered-")) {
            assert.equal(event.type, "issue.updated", `${client.name}: unexpected event type`)
          }
        }
        client.received.push(...ids)
      })
    }

    const expectedAll: number[] = []
    const expectedFiltered: number[] = []
    let matchedSeq = 0
    let otherEvents = 0

    for (const batchSize of PUBLISH_BATCHES) {
      const beforeBatch = selectCount
      const matched: number[] = []
      const filtered: number[] = []
      await api.db.transaction(async (tx) => {
        for (let i = 0; i < OTHER_PER_BATCH; i++) {
          await appendEvent(tx, { type: "issue.created", actor, projectId: otherProject.id, data: {} })
          otherEvents++
        }
        for (let i = 0; i < batchSize; i++) {
          const seq = matchedSeq++
          const type: BordEventType = seq % 2 === 0 ? "issue.created" : "issue.updated"
          const id = await appendEvent(tx, { type, actor, projectId: project.id, data: { note: `seq-${seq}` } })
          matched.push(id)
          if (type === "issue.updated") filtered.push(id)
        }
      })
      expectedAll.push(...matched)
      expectedFiltered.push(...filtered)
      await Promise.all([consume(fullClients, matched), consume(filteredClients, filtered)])
      perBatchSelects.push(selectCount - beforeBatch)
    }
    assert.ok(expectedAll.length >= 400, `expected at least 400 matching events, got ${expectedAll.length}`)
    checkpoints.afterBatches = selectCount

    // Let the last committed batch's notifications and scans settle.
    await delay(POLL_MS * 2)

    // A silent direct insert (no pg_notify) must arrive via the shared poll fallback.
    const beforeSilent = selectCount
    const [silentRow] = await api.db
      .insert(eventLog)
      .values({ type: "issue.updated", actorUserId: alice.id, projectId: project.id, data: { note: "silent-poll" } })
      .returning({ id: eventLog.id })
    const silentId = silentRow!.id
    expectedAll.push(silentId)
    expectedFiltered.push(silentId)
    await Promise.all([consume(fullClients, [silentId]), consume(filteredClients, [silentId])])
    checkpoints.silentPoll = selectCount - beforeSilent

    // The slow paused reader had a tiny queue and was never drained during publishing.
    const beforeSlow = selectCount
    const slowPrefix = await slowClient.sse.events(SLOW_PREFIX, 15_000)
    const slowPrefixIds = slowPrefix.map((event) => Number(event.cursor))
    assert.deepEqual(slowPrefixIds, expectedAll.slice(0, SLOW_PREFIX), "slow reader: ordered prefix mismatch")
    assert.equal(slowPrefix[0]?.actor?.kind, "user", "slow reader: actor was not resolved")
    slowClient.received.push(...slowPrefixIds)
    const slowCatchupSelects = selectCount - beforeSlow
    assert.ok(slowCatchupSelects > 0, "slow paused reader should need shared catch-up reads to resume")

    // Simulate reconnect from the last consumed cursor while still far behind.
    const lastConsumed = slowClient.received.at(-1)!
    await slowClient.sse.cancel()
    slowClient.cancelled = true
    const resumedClient = openClient(
      "resumed",
      project.id,
      { maxBufferedBytes: 1024 * 1024 },
      null,
      lastConsumed
    )
    await resumedClient.sse.comment("connected", 5_000)
    const remaining = expectedAll.slice(SLOW_PREFIX)
    const beforeResume = selectCount
    const resumedEvents = await resumedClient.sse.events(remaining.length, 30_000)
    const resumedIds = resumedEvents.map((event) => Number(event.cursor))
    assert.deepEqual(resumedIds, remaining, "resumed reader: ordered remaining ids mismatch")
    resumedClient.received.push(...resumedIds)
    assert.deepEqual([...slowClient.received, ...resumedClient.received], expectedAll, "combined slow resume mismatch")
    checkpoints.slowResume = selectCount - beforeResume

    // A live event after resumption is delivered once, with no replay duplicates.
    const finalId = await appendEvent(api.db, {
      type: "issue.updated",
      actor,
      projectId: project.id,
      data: { note: "final" },
    })
    expectedAll.push(finalId)
    expectedFiltered.push(finalId)
    await Promise.all([
      consume(fullClients, [finalId]),
      consume(filteredClients, [finalId]),
      consume([resumedClient], [finalId]),
    ])
    // Check every stream, including quiet subscribers, through the final publication.
    await Promise.all([...fullClients, ...filteredClients, ...quietClients, resumedClient].map(async (client) => {
      const result = await client.sse.result(250)
      assert.equal(result.kind, "timeout", `${client.name}: unexpected event or premature close`)
    }))

    for (const client of fullClients) {
      assert.deepEqual(client.received, expectedAll, `${client.name}: full ordered delivery mismatch`)
    }
    for (const client of filteredClients) {
      assert.deepEqual(client.received, expectedFiltered, `${client.name}: filtered ordered delivery mismatch`)
    }
    for (const client of quietClients) {
      assert.equal(client.received.length, 0, `${client.name}: quiet subscriber received events`)
    }

    const subscriberEquivalent = SUBSCRIBERS * (PUBLISH_BATCHES.length + 2) // batches + silent + final
    assert.ok(
      selectCount < subscriberEquivalent,
      `shared select count ${selectCount} is not below naive per-subscriber count ${subscriberEquivalent}`
    )
    assert.ok(
      perBatchSelects.every((count) => count < FULL_CLIENTS + FILTERED_CLIENTS),
      `per-batch shared selects not below subscriber count: ${perBatchSelects.join(",")}`
    )

    const dataset = {
      subscribers: {
        total: SUBSCRIBERS,
        full: FULL_CLIENTS,
        typeFiltered: FILTERED_CLIENTS,
        quiet: QUIET_CLIENTS,
        slowPaused: 1,
      },
      batchSizes: [...PUBLISH_BATCHES],
      matchingCommittedEvents: expectedAll.length - 1,
      matchingCommittedIncludingFinal: expectedAll.length,
      filteredCommittedEvents: expectedFiltered.length - 1,
      otherProjectEvents: otherEvents,
      silentInsertId: silentId,
      finalEventId: finalId,
      slowPausedPrefixConsumed: SLOW_PREFIX,
      slowResumedFromCursor: lastConsumed,
      totalDeliveredPerFullClient: expectedAll.length,
      totalDeliveredPerFilteredClient: expectedFiltered.length,
    }

    return {
      dataset,
      delivery: {
        fullClients: fullClients.length,
        filteredClients: filteredClients.length,
        quietClients: quietClients.length,
        slowClients: 1,
        fullDeliveries: fullClients.reduce((sum, client) => sum + client.received.length, 0),
        filteredDeliveries: filteredClients.reduce((sum, client) => sum + client.received.length, 0),
        quietDeliveries: 0,
        slowPrefixDeliveries: slowClient.received.length,
        resumedDeliveries: resumedClient.received.length,
        exactOrderVerified: true,
        silentPollFallbackVerified: true,
        pauseResumeFromLastConsumedCursor: lastConsumed,
        noDuplicatesAfterResume: true,
      },
      selectCounts: {
        shared: selectCount,
        subscribers: SUBSCRIBERS,
        naivePerSubscriber: subscriberEquivalent,
        sharedToSubscriberRatio: round(selectCount / subscriberEquivalent),
        afterConnect: checkpoints.afterConnect ?? 0,
        afterBatches: checkpoints.afterBatches ?? 0,
        perBatch: perBatchSelects,
        silentPoll: checkpoints.silentPoll ?? 0,
        slowCatchup: slowCatchupSelects,
        resumedCatchup: checkpoints.slowResume ?? 0,
      },
      invariants: {
        atLeast400Published: expectedAll.length - 1 >= 400,
        orderedExactIds: true,
        quietTimedOut: true,
        slowPausedAndResumed: true,
        sharedReadsBelowSubscriberEquivalent: selectCount < subscriberEquivalent,
        publishedRowsTotal: expectedAll.length + otherEvents,
      },
    }
  } finally {
    target.select = originalSelect
    await Promise.all(
      clients.map(async (client) => {
        if (client.cancelled) return
        client.cancelled = true
        await client.sse.cancel()
      })
    )
  }
}
