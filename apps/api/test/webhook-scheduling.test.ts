import { eventLog, webhookDeliveries, webhooks } from "@bord/db"
import { eq, inArray, sql } from "drizzle-orm"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import { deliverDue } from "../../worker/src/webhooks.ts"
import { recordEvent } from "../src/services/derived-state.ts"
import type { HostLookup } from "../src/services/webhook-url.ts"
import { startApi, type TestApi } from "./harness.ts"

let api: TestApi
const hookIds: string[] = []
const eventIds: number[] = []
const deliveryIds: string[] = []

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = () => r()
  })
  return { promise, resolve }
}

function okResponse() {
  return new Response("ok", { status: 200 })
}

function requestUrl(input: Parameters<typeof globalThis.fetch>[0]): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url
}

function normalizedHost(url: string): string {
  return new URL(url).hostname.toLowerCase().replace(/\.+$/, "")
}

function deliveryIdOf(init?: RequestInit): string {
  const id = new Headers(init?.headers).get("x-bord-delivery")
  if (!id) throw new Error("missing x-bord-delivery header")
  return id
}

async function within<T>(promise: Promise<T>, label: string, timeoutMs = 5_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

async function waitFor(condition: () => boolean | Promise<boolean>, label: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await condition()) return
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function createEvent() {
  const id = await recordEvent(api.db, { type: "issue.created", actor: null })
  eventIds.push(id)
  return id
}

async function seedDeliveries(entries: Array<{ url: string; due?: Date }>, eventId: number) {
  const hooks = await api.db
    .insert(webhooks)
    .values(
      entries.map((entry) => ({
        url: entry.url,
        secret: "whsec_test_scheduling_secret_123456",
        events: [],
        active: true,
      }))
    )
    .returning()
  hookIds.push(...hooks.map((hook) => hook.id))
  const hookByUrl = new Map(hooks.map((hook) => [hook.url, hook]))
  const deliveries = await api.db
    .insert(webhookDeliveries)
    .values(
      entries.map((entry, index) => ({
        webhookId: hookByUrl.get(entry.url)!.id,
        eventId,
        eventType: "issue.created",
        nextAttemptAt: entry.due ?? new Date(Date.now() - 60_000 - (entries.length - index)),
      }))
    )
    .returning()
  deliveryIds.push(...deliveries.map((delivery) => delivery.id))
  const deliveryByHook = new Map(deliveries.map((delivery) => [delivery.webhookId, delivery]))
  return entries.map((entry) => {
    const hook = hookByUrl.get(entry.url)!
    return { hook, delivery: deliveryByHook.get(hook.id)! }
  })
}

async function seedOne(url: string, eventId: number) {
  const [entry] = await seedDeliveries([{ url }], eventId)
  return entry!.delivery
}

async function readDelivery(id: string) {
  const [row] = await api.db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, id))
  return row!
}

async function waitForDelivery(id: string, predicate: (row: Awaited<ReturnType<typeof readDelivery>>) => boolean, label: string) {
  let row = await readDelivery(id)
  await waitFor(
    async () => {
      row = await readDelivery(id)
      return predicate(row)
    },
    label
  )
  return row
}

async function cleanup() {
  if (!api) return
  if (deliveryIds.length) {
    await api.db.delete(webhookDeliveries).where(inArray(webhookDeliveries.id, [...deliveryIds]))
  }
  if (hookIds.length) {
    await api.db.delete(webhookDeliveries).where(inArray(webhookDeliveries.webhookId, [...hookIds]))
    await api.db.delete(webhooks).where(inArray(webhooks.id, [...hookIds]))
  }
  if (eventIds.length) {
    await api.db.delete(eventLog).where(inArray(eventLog.id, [...eventIds]))
  }
  hookIds.length = 0
  eventIds.length = 0
  deliveryIds.length = 0
}

beforeAll(async () => {
  api = await startApi()
})

afterEach(cleanup)

afterAll(async () => {
  await cleanup()
  await api?.stop()
})

const publicLookup: HostLookup = async () => [{ address: "93.184.216.34" }]

describe("webhook scheduling", () => {
  it("delivers a fast later-due host while a larger slow backlog shares one hostname", async () => {
    const eventId = await createEvent()
    const slow = await seedDeliveries(
      Array.from({ length: 25 }, (_, index) => ({
        url: `https://slow.example/hooks/${index}`,
        due: new Date(Date.now() - 120_000 + index),
      })),
      eventId
    )
    const [fast] = await seedDeliveries(
      [{ url: "https://fast.example/hook", due: new Date(Date.now() - 1_000) }],
      eventId
    )

    const slowRelease = signal()
    const slowStarted = signal()
    const fastStarted = signal()
    const calls = new Map<string, number>()
    let slowStartedCount = 0
    let slowActive = 0
    let maxSlowActive = 0
    let released = false

    const fetchImpl: typeof globalThis.fetch = (input, init) => {
      const url = requestUrl(input)
      const deliveryId = deliveryIdOf(init)
      calls.set(deliveryId, (calls.get(deliveryId) ?? 0) + 1)
      const host = normalizedHost(url)
      if (host === "slow.example") {
        slowStartedCount++
        slowActive++
        maxSlowActive = Math.max(maxSlowActive, slowActive)
        slowStarted.resolve()
        const respond = () => {
          slowActive--
          return okResponse()
        }
        if (released) return Promise.resolve().then(respond)
        return slowRelease.promise.then(respond)
      }
      if (host === "fast.example") {
        fastStarted.resolve()
        return Promise.resolve(okResponse())
      }
      return Promise.reject(new Error(`unexpected URL ${url}`))
    }

    const run = deliverDue(api.db, { fetch: fetchImpl, allowPrivateUrls: true, timeoutMs: 10_000 })
    try {
      await within(fastStarted.promise, "fast host to start")
      await within(slowStarted.promise, "slow host to start")
      const fastRow = await waitForDelivery(fast!.delivery.id, (row) => row.status === "delivered", "fast delivery to settle")
      expect(fastRow.status).toBe("delivered")
      // Different paths on slow.example share one destination, so the default cap keeps slots free.
      expect(slowStartedCount).toBeGreaterThan(0)
      expect(slowStartedCount).toBeLessThanOrEqual(2)

      const slowRows = await api.db
        .select()
        .from(webhookDeliveries)
        .where(
          inArray(
            webhookDeliveries.id,
            slow.map((entry) => entry.delivery.id)
          )
        )
      expect(slowRows.every((row) => row.status === "pending" && row.deliveredAt === null)).toBe(true)

      released = true
      slowRelease.resolve()
      const result = await within(run, "slow pass to finish", 10_000)
      expect(result).toEqual({ delivered: calls.size, failed: 0, retried: 0 })
    } finally {
      released = true
      slowRelease.resolve()
      await run.catch(() => {})
    }

    expect(calls.get(fast!.delivery.id)).toBe(1)
    for (const count of calls.values()) expect(count).toBe(1)
    // Refilling successful waves may run more slow deliveries, but never above the host cap at once.
    expect(maxSlowActive).toBeLessThanOrEqual(2)
  })

  it("refills successful waves on a single host within one pass", async () => {
    const eventId = await createEvent()
    const seeded = await seedDeliveries(
      Array.from({ length: 6 }, (_, index) => ({ url: `https://single.example/hooks/${index}` })),
      eventId
    )
    const calls = new Map<string, number>()
    let activeHost = 0
    let maxActiveHost = 0

    const fetchImpl: typeof globalThis.fetch = (_input, init) => {
      const deliveryId = deliveryIdOf(init)
      calls.set(deliveryId, (calls.get(deliveryId) ?? 0) + 1)
      activeHost++
      maxActiveHost = Math.max(maxActiveHost, activeHost)
      return Promise.resolve().then(() => {
        activeHost--
        return okResponse()
      })
    }

    const result = await within(
      deliverDue(api.db, {
        fetch: fetchImpl,
        allowPrivateUrls: true,
        concurrency: 4,
        perDestination: 2,
        timeoutMs: 5_000,
      }),
      "single-host waves",
      5_000
    )
    expect(result).toEqual({ delivered: 6, failed: 0, retried: 0 })
    expect(calls.size).toBe(6)
    for (const count of calls.values()) expect(count).toBe(1)
    expect(maxActiveHost).toBeLessThanOrEqual(2)

    const rows = await api.db
      .select()
      .from(webhookDeliveries)
      .where(
        inArray(
          webhookDeliveries.id,
          seeded.map((entry) => entry.delivery.id)
        )
      )
    expect(rows.every((row) => row.status === "delivered" && row.attempts === 1)).toBe(true)
  })

  it("enforces global and per-host limits without early reservations", async () => {
    const eventId = await createEvent()
    const hosts = ["alpha.example", "beta.example", "gamma.example", "delta.example"]
    const entries = hosts.flatMap((host, hostIndex) =>
      Array.from({ length: 3 }, (_, index) => ({
        // Mixed case and trailing dots normalize to the same destination host.
        url: `https://${index % 2 === 0 ? host.toUpperCase() + "." : host}/hooks/${hostIndex}-${index}`,
        due: new Date(Date.now() - 120_000 + hostIndex * 1_000 + index),
      }))
    )
    const seeded = await seedDeliveries(entries, eventId)
    const deliveryIdsSet = new Set(seeded.map((entry) => entry.delivery.id))

    const gates: Array<{ deliveryId: string; host: string; release: () => void }> = []
    const calls = new Map<string, number>()
    const activeByHost = new Map<string, number>()
    const maxByHost = new Map<string, number>()
    let active = 0
    let maxActive = 0
    let started = 0
    let auto = false

    const fetchImpl: typeof globalThis.fetch = (input, init) => {
      const host = normalizedHost(requestUrl(input))
      const deliveryId = deliveryIdOf(init)
      calls.set(deliveryId, (calls.get(deliveryId) ?? 0) + 1)
      started++
      active++
      maxActive = Math.max(maxActive, active)
      const hostActive = (activeByHost.get(host) ?? 0) + 1
      activeByHost.set(host, hostActive)
      maxByHost.set(host, Math.max(maxByHost.get(host) ?? 0, hostActive))

      const finish = () => {
        active--
        activeByHost.set(host, (activeByHost.get(host) ?? 1) - 1)
        return okResponse()
      }

      if (auto) return Promise.resolve().then(finish)
      const gate = signal()
      gates.push({ deliveryId, host, release: gate.resolve })
      return gate.promise.then(finish)
    }

    const run = deliverDue(api.db, {
      fetch: fetchImpl,
      allowPrivateUrls: true,
      concurrency: 4,
      perDestination: 1,
      timeoutMs: 10_000,
    })
    try {
      await waitFor(() => gates.length >= 4, "four concurrent fetches")
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(started).toBe(4)
      expect(active).toBe(4)
      expect(new Set(gates.map((gate) => gate.host)).size).toBe(4)
      for (const value of activeByHost.values()) expect(value).toBeLessThanOrEqual(1)

      auto = true
      for (const gate of gates.splice(0)) gate.release()
      await within(run, "all delivery attempts to finish", 10_000)
    } finally {
      auto = true
      for (const gate of gates.splice(0)) gate.release()
      await run.catch(() => {})
    }

    expect(maxActive).toBe(4)
    for (const value of maxByHost.values()) expect(value).toBeLessThanOrEqual(1)
    expect(active).toBe(0)
    for (const count of calls.values()) expect(count).toBe(1)
    expect(started).toBeGreaterThanOrEqual(4)
    expect(started).toBe(calls.size)
    expect([...calls.keys()].every((id) => deliveryIdsSet.has(id))).toBe(true)

    const rows = await api.db
      .select()
      .from(webhookDeliveries)
      .where(inArray(webhookDeliveries.id, [...deliveryIdsSet]))
    for (const row of rows) {
      if (row.attempts === 0) expect(row.status).toBe("pending")
      else expect(row).toMatchObject({ status: "delivered", attempts: 1 })
    }
  })

  it("claims two unblocked due deliveries while older rows are locked", async () => {
    const eventId = await createEvent()
    const seeded = await seedDeliveries(
      Array.from({ length: 6 }, (_, index) => ({
        url: `https://locked-${index}.example/hook`,
        due: new Date(Date.now() - 60_000 + index * 1_000),
      })),
      eventId
    )
    const [first, second] = seeded
    const locked = signal()
    const release = signal()
    const lockTx = api.db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(webhookDeliveries)
        .where(inArray(webhookDeliveries.id, [first!.delivery.id, second!.delivery.id]))
        .for("update")
      expect(rows).toHaveLength(2)
      locked.resolve()
      await release.promise
    })

    const attempted: string[] = []
    const fetchImpl: typeof globalThis.fetch = (_input, init) => {
      attempted.push(deliveryIdOf(init))
      return Promise.resolve(okResponse())
    }
    let run: ReturnType<typeof deliverDue> | undefined
    try {
      await within(locked.promise, "older due rows to be locked")
      run = deliverDue(api.db, {
        fetch: fetchImpl,
        allowPrivateUrls: true,
        batch: 2,
        timeoutMs: 500,
      })
      const result = await within(run, "deliveries while older rows stay locked", 3_000)
      expect(result).toEqual({ delivered: 2, failed: 0, retried: 0 })
      expect(attempted).toHaveLength(2)
      expect(new Set(attempted)).toEqual(new Set([seeded[2]!.delivery.id, seeded[3]!.delivery.id]))
      expect(attempted).not.toContain(first!.delivery.id)
      expect(attempted).not.toContain(second!.delivery.id)
    } finally {
      release.resolve()
      await lockTx.catch(() => {})
      await run?.catch(() => {})
    }
  })

  it("does not retry a zero-backoff failure twice within one pass", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://retry.example/hook", eventId)
    let calls = 0
    const fetchImpl: typeof globalThis.fetch = async () => {
      calls++
      return new Response("busy", { status: 503 })
    }
    const options = {
      fetch: fetchImpl,
      allowPrivateUrls: true,
      backoffMs: [0, 0],
      timeoutMs: 2_000,
    }

    expect(await deliverDue(api.db, options)).toEqual({ delivered: 0, failed: 0, retried: 1 })
    expect(calls).toBe(1)
    expect(await readDelivery(delivery!.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      responseStatus: 503,
      lastError: "answered 503",
    })

    expect(await deliverDue(api.db, options)).toEqual({ delivered: 0, failed: 0, retried: 1 })
    expect(calls).toBe(2)
    expect(await readDelivery(delivery!.id)).toMatchObject({ status: "pending", attempts: 2 })
  })

  it("times out a hung DNS lookup without POSTing", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://hung-dns.example/hook", eventId)
    let fetchCalls = 0
    const fetchImpl: typeof globalThis.fetch = async () => {
      fetchCalls++
      return okResponse()
    }
    const lookup: HostLookup = () => new Promise(() => {})

    const result = await within(
      deliverDue(api.db, {
        fetch: fetchImpl,
        allowPrivateUrls: false,
        lookup,
        timeoutMs: 200,
        backoffMs: [60_000],
      }),
      "hung DNS deadline",
      5_000
    )
    expect(fetchCalls).toBe(0)
    expect(result).toEqual({ delivered: 0, failed: 0, retried: 1 })
    const row = await readDelivery(delivery!.id)
    expect(row).toMatchObject({ status: "pending", attempts: 1, responseStatus: null })
    expect(row.lastError).toBeTruthy()
  })

  it("never POSTs when DNS resolves successfully after the deadline", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://late-dns.example/hook", eventId)
    let fetchCalls = 0
    const fetchImpl: typeof globalThis.fetch = async () => {
      fetchCalls++
      return okResponse()
    }
    const lookupStarted = signal()
    const lookupGate = deferred<{ address: string }[]>()
    const lookup: HostLookup = () => {
      lookupStarted.resolve()
      return lookupGate.promise
    }

    const run = deliverDue(api.db, {
      fetch: fetchImpl,
      allowPrivateUrls: false,
      lookup,
      timeoutMs: 200,
      backoffMs: [60_000],
    })
    try {
      await within(lookupStarted.promise, "lookup to start")
      await new Promise((resolve) => setTimeout(resolve, 500))
      lookupGate.resolve([{ address: "93.184.216.34" }])
      const result = await within(run, "late DNS pass", 5_000)
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(fetchCalls).toBe(0)
      expect(result).toEqual({ delivered: 0, failed: 0, retried: 1 })
      expect(await readDelivery(delivery!.id)).toMatchObject({
        status: "pending",
        attempts: 1,
        responseStatus: null,
      })
    } finally {
      lookupGate.resolve([{ address: "93.184.216.34" }])
      await run.catch(() => {})
    }
  })

  it("times out a fetch that ignores its abort signal", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://stuck-fetch.example/hook", eventId)
    let fetchCalls = 0
    let capturedSignal: AbortSignal | null | undefined
    const fetchImpl: typeof globalThis.fetch = (_input, init) => {
      fetchCalls++
      capturedSignal = init?.signal
      return new Promise<Response>(() => {})
    }

    const result = await within(
      deliverDue(api.db, {
        fetch: fetchImpl,
        allowPrivateUrls: true,
        timeoutMs: 150,
        backoffMs: [60_000],
      }),
      "noncooperative fetch timeout",
      5_000
    )
    expect(fetchCalls).toBe(1)
    expect(capturedSignal).toBeDefined()
    expect(capturedSignal?.aborted).toBe(true)
    expect(result).toEqual({ delivered: 0, failed: 0, retried: 1 })
    expect(await readDelivery(delivery!.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      responseStatus: null,
    })
  })

  it("uses one deadline for both DNS and HTTP", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://one-deadline.example/hook", eventId)
    const timeoutMs = 2_000
    const lookupDelayMs = 1_500
    let fetchCalls = 0
    let capturedSignal: AbortSignal | null | undefined
    const fetchImpl: typeof globalThis.fetch = (_input, init) => {
      fetchCalls++
      capturedSignal = init?.signal
      return new Promise<Response>(() => {})
    }
    const lookup: HostLookup = () =>
      new Promise((resolve) => {
        setTimeout(() => resolve([{ address: "93.184.216.34" }]), lookupDelayMs)
      })

    const startedAt = Date.now()
    const result = await within(
      deliverDue(api.db, {
        fetch: fetchImpl,
        allowPrivateUrls: false,
        lookup,
        timeoutMs,
        backoffMs: [60_000],
      }),
      "combined DNS and HTTP deadline",
      6_000
    )
    const elapsed = Date.now() - startedAt

    expect(fetchCalls).toBe(1)
    expect(capturedSignal?.aborted).toBe(true)
    expect(result).toEqual({ delivered: 0, failed: 0, retried: 1 })
    // A fresh timeout after DNS would finish around 3.5s; one shared deadline is ~2s.
    expect(elapsed).toBeLessThan(2_800)
    expect(await readDelivery(delivery!.id)).toMatchObject({
      status: "pending",
      attempts: 1,
      responseStatus: null,
    })
  })

  it("permanently fails a blocked destination without retrying", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://blocked.example/hook", eventId)
    let fetchCalls = 0
    const fetchImpl: typeof globalThis.fetch = async () => {
      fetchCalls++
      return okResponse()
    }
    const lookup: HostLookup = async () => [{ address: "10.1.2.3" }]
    const options = { fetch: fetchImpl, allowPrivateUrls: false, lookup, timeoutMs: 1_000 }

    expect(await deliverDue(api.db, options)).toEqual({ delivered: 0, failed: 1, retried: 0 })
    expect(fetchCalls).toBe(0)
    const failed = await readDelivery(delivery!.id)
    expect(failed).toMatchObject({ status: "failed", attempts: 1, responseStatus: null })
    expect(failed.lastError).toMatch(/blocked/)

    expect(await deliverDue(api.db, options)).toEqual({ delivered: 0, failed: 0, retried: 0 })
    expect(fetchCalls).toBe(0)
    expect((await readDelivery(delivery!.id)).attempts).toBe(1)
  })

  it("shares due deliveries between competing workers without duplicating attempts", async () => {
    const eventId = await createEvent()
    const seeded = await seedDeliveries(
      Array.from({ length: 6 }, (_, index) => ({
        url: `https://worker-${index}.example/hook`,
        due: new Date(Date.now() - 60_000 + index),
      })),
      eventId
    )
    const deliveryIdsSet = new Set(seeded.map((entry) => entry.delivery.id))
    const calls = new Map<string, number>()
    const gates: Array<() => void> = []
    const twoStarted = signal()
    let started = 0
    let open = true

    const fetchImpl: typeof globalThis.fetch = (_input, init) => {
      const deliveryId = deliveryIdOf(init)
      calls.set(deliveryId, (calls.get(deliveryId) ?? 0) + 1)
      started++
      if (started >= 2) twoStarted.resolve()
      if (!open) return Promise.resolve(okResponse())
      const gate = signal()
      gates.push(gate.resolve)
      return gate.promise.then(okResponse)
    }
    const options = {
      fetch: fetchImpl,
      allowPrivateUrls: true,
      batch: 2,
      concurrency: 2,
      perDestination: 2,
      timeoutMs: 10_000,
      backoffMs: [60_000],
    }

    const first = deliverDue(api.db, options)
    const second = deliverDue(api.db, options)
    try {
      await within(twoStarted.promise, "both workers to start fetches")
      open = false
      for (const release of gates.splice(0)) release()
      const results = await within(Promise.all([first, second]), "both workers to finish", 10_000)
      expect(results.reduce((sum, result) => sum + result.delivered, 0)).toBe(4)
      expect(results.reduce((sum, result) => sum + result.failed + result.retried, 0)).toBe(0)
    } finally {
      open = false
      for (const release of gates.splice(0)) release()
      await Promise.allSettled([first, second])
    }

    expect(calls.size).toBe(4)
    for (const count of calls.values()) expect(count).toBe(1)
    expect([...calls.keys()].every((id) => deliveryIdsSet.has(id))).toBe(true)

    const rows = await api.db
      .select()
      .from(webhookDeliveries)
      .where(inArray(webhookDeliveries.id, [...deliveryIdsSet]))
    expect(rows.filter((row) => row.status === "delivered")).toHaveLength(4)
    expect(rows.filter((row) => row.status === "delivered").every((row) => row.attempts === 1)).toBe(true)
    expect(rows.filter((row) => row.status === "pending")).toHaveLength(2)
    expect(rows.filter((row) => row.status === "pending").every((row) => row.attempts === 0 && row.claimToken === null)).toBe(true)

    const rest = await deliverDue(api.db, { ...options, batch: 2 })
    expect(rest).toEqual({ delivered: 2, failed: 0, retried: 0 })
    expect(calls.size).toBe(6)
    for (const count of calls.values()) expect(count).toBe(1)
  })

  it("fences a stale attempt after lease expiry and counts only the winning settlement", async () => {
    const eventId = await createEvent()
    const delivery = await seedOne("https://stale.example/hook", eventId)
    const oldGate = deferred<Response>()
    const oldStarted = signal()
    let oldCalls = 0
    let newCalls = 0
    const oldFetch: typeof globalThis.fetch = () => {
      oldCalls++
      oldStarted.resolve()
      return oldGate.promise
    }
    const newFetch: typeof globalThis.fetch = async () => {
      newCalls++
      return okResponse()
    }

    const firstRun = deliverDue(api.db, {
      fetch: oldFetch,
      allowPrivateUrls: true,
      timeoutMs: 10_000,
      backoffMs: [60_000],
    })
    try {
      await within(oldStarted.promise, "old attempt to start")
      const claimed = await readDelivery(delivery!.id)
      expect(claimed.status).toBe("pending")
      expect(claimed.claimToken).toEqual(expect.any(String))
      const oldToken = claimed.claimToken

      // Simulate the lease expiring while the old worker is still waiting on its request.
      await api.db
        .update(webhookDeliveries)
        .set({ nextAttemptAt: sql`now() - interval '1 minute'` })
        .where(eq(webhookDeliveries.id, delivery!.id))

      const secondResult = await within(
        deliverDue(api.db, {
          fetch: newFetch,
          allowPrivateUrls: true,
          timeoutMs: 5_000,
          backoffMs: [60_000],
        }),
        "new winner to settle"
      )
      expect(secondResult).toEqual({ delivered: 1, failed: 0, retried: 0 })
      const settled = await readDelivery(delivery!.id)
      expect(settled).toMatchObject({
        status: "delivered",
        attempts: 1,
        responseStatus: 200,
        lastError: null,
      })
      expect(settled.deliveredAt).not.toBeNull()
      expect(settled.claimToken).not.toBe(oldToken)

      oldGate.resolve(new Response("busy", { status: 503 }))
      const staleResult = await within(firstRun, "old attempt to finish")
      expect(staleResult).toEqual({ delivered: 0, failed: 0, retried: 0 })
      const final = await readDelivery(delivery!.id)
      expect(final).toMatchObject({
        status: "delivered",
        attempts: 1,
        responseStatus: 200,
        lastError: null,
      })
      expect(final.deliveredAt).not.toBeNull()
      expect(final.claimToken).not.toBe(oldToken)
    } finally {
      oldGate.resolve(new Response("busy", { status: 503 }))
      await firstRun.catch(() => {})
    }
    expect(oldCalls).toBe(1)
    expect(newCalls).toBe(1)
  })
})
