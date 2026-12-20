import { readFile } from "node:fs/promises"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { createDb, migrateBord } from "@bord/db"
import { sql as dsql } from "drizzle-orm"
import { startApi, type TestApi } from "../harness.ts"
import { runEventLoad } from "./events.ts"
import { runReadLoad } from "./reads.ts"
import { runRecoveryLoad } from "./recovery.ts"

type LoadTarget = { url: string; databaseName: string; host: string }
type PhaseTiming = {
  wallMs: number
  eventLoopDelayMs: { resolutionMs: number; p50: number; p95: number; p99: number; max: number }
}
type Failure = { phase: string; message: string }

const EVENT_LOOP_RESOLUTION_MS = 10
const round = (value: number, digits = 2) => Number(value.toFixed(digits))

function parseLoadDatabaseUrl(raw: string | undefined): LoadTarget {
  if (!raw) {
    throw new Error("BORD_LOAD_DATABASE_URL is required (explicit fresh local postgres database; .env is not read)")
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error("BORD_LOAD_DATABASE_URL must be a valid postgres:// URL")
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("BORD_LOAD_DATABASE_URL must use postgres:// or postgresql://")
  }
  if (raw.includes("?") || url.search !== "" || url.searchParams.size > 0) {
    throw new Error("BORD_LOAD_DATABASE_URL must not include query parameters")
  }
  if (raw.includes("#") || url.hash !== "") {
    throw new Error("BORD_LOAD_DATABASE_URL must not include a fragment")
  }
  const host = url.hostname.toLowerCase()
  if (!["localhost", "127.0.0.1", "[::1]", "::1"].includes(host)) {
    throw new Error("BORD_LOAD_DATABASE_URL must point to a loopback postgres host (localhost, 127.0.0.1, or ::1)")
  }
  if (!url.pathname.startsWith("/") || url.pathname.slice(1).includes("/")) {
    throw new Error("BORD_LOAD_DATABASE_URL must name a single database")
  }
  let databaseName: string
  try {
    databaseName = decodeURIComponent(url.pathname.slice(1))
  } catch {
    throw new Error("BORD_LOAD_DATABASE_URL database name is not valid")
  }
  if (!/^bord_load_[a-z0-9_]+$/.test(databaseName)) {
    throw new Error("BORD_LOAD_DATABASE_URL database name must match /^bord_load_[a-z0-9_]+$/")
  }
  return { url: raw, databaseName, host }
}

async function readApiVersion() {
  try {
    const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8")
    const pkg = JSON.parse(raw) as { version?: unknown }
    return typeof pkg.version === "string" ? pkg.version : "unknown"
  } catch {
    return "unknown"
  }
}

function safeErrorMessage(error: unknown, secrets: string[]) {
  let message = error instanceof Error ? error.message : String(error)
  for (const secret of secrets) {
    if (secret) message = message.split(secret).join("[redacted]")
  }
  message = message.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "[redacted]")
  return message
}

async function measurePhase<T>(
  name: string,
  fn: () => Promise<T>,
  timings: Record<string, PhaseTiming>
): Promise<T> {
  const histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_RESOLUTION_MS })
  histogram.enable()
  const started = performance.now()
  try {
    return await fn()
  } finally {
    histogram.disable()
    const ms = (ns: number) =>
      round((Number.isFinite(ns) ? Math.max(0, ns) : 0) / 1e6, 3)
    timings[name] = {
      wallMs: round(performance.now() - started),
      eventLoopDelayMs: {
        resolutionMs: EVENT_LOOP_RESOLUTION_MS,
        p50: ms(histogram.percentile(50)),
        p95: ms(histogram.percentile(95)),
        p99: ms(histogram.percentile(99)),
        max: ms(histogram.max),
      },
    }
  }
}

function secretValues(raw: string | undefined) {
  const secrets: string[] = []
  if (!raw) return secrets
  secrets.push(raw)
  try {
    const url = new URL(raw)
    if (url.password) {
      secrets.push(url.password)
      try {
        secrets.push(decodeURIComponent(url.password))
      } catch {}
    }
  } catch {}
  return secrets
}

async function main() {
  const startedAll = performance.now()
  const rawUrl = process.env.BORD_LOAD_DATABASE_URL
  const secrets = secretValues(rawUrl)
  const failures: Failure[] = []
  const results: Record<string, unknown> = {}
  const timings: Record<string, PhaseTiming> = {}
  const apiVersion = await readApiVersion()
  const savedTestDatabaseUrl = process.env.TEST_DATABASE_URL
  const savedDatabaseUrl = process.env.DATABASE_URL
  let databaseName = ""
  let postgresVersion = ""
  let api: TestApi | undefined

  try {
    const target = parseLoadDatabaseUrl(rawUrl)
    databaseName = target.databaseName

    // Validate the explicit disposable database before migrating anything.
    const { db, close } = createDb(target.url, { max: 1 })
    try {
      const [row] = await db.execute<{ name: string; version: string }>(
        dsql`select current_database() as name, current_setting('server_version') as version`
      )
      if (!row || row.name !== target.databaseName) {
        throw new Error("connected current_database does not match BORD_LOAD_DATABASE_URL")
      }
      postgresVersion = row.version
      const [bordSchema] = await db.execute<{ present: number }>(
        dsql`select 1 as present from pg_namespace where nspname = 'bord' limit 1`
      )
      if (bordSchema) {
        throw new Error("load database already has a bord schema; use a fresh disposable database")
      }
      const [userTable] = await db.execute<{ present: number }>(dsql`
        select 1 as present
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where not (starts_with(n.nspname, 'pg_') or n.nspname = 'information_schema')
          and c.relkind in ('r', 'p', 'm', 'f', 'v', 'S')
        limit 1
      `)
      if (userTable) {
        throw new Error("load database already has user tables; use a fresh disposable database")
      }
    } finally {
      await close()
    }

    await migrateBord(target.url)

    process.env.TEST_DATABASE_URL = target.url
    process.env.DATABASE_URL = target.url
    api = await startApi({
      auth: "mock",
      env: {
        DATABASE_URL: target.url,
        S3_ENDPOINT: "",
        S3_ACCESS_KEY_ID: "",
        S3_SECRET_ACCESS_KEY: "",
        S3_BUCKET: "bord-load",
      },
    })
    const runningApi = api

    const phases: Array<[string, () => Promise<unknown>]> = [
      ["readLoad", () => runReadLoad(runningApi)],
      ["eventLoad", () => runEventLoad(runningApi)],
      ["recoveryLoad", () => runRecoveryLoad(runningApi)],
    ]
    for (const [name, run] of phases) {
      try {
        results[name] = await measurePhase(name, run, timings)
      } catch (error) {
        failures.push({ phase: name, message: safeErrorMessage(error, secrets) })
      }
    }
  } catch (error) {
    failures.push({ phase: "setup", message: safeErrorMessage(error, secrets) })
  } finally {
    if (api) {
      try {
        await api.stop()
      } catch (error) {
        failures.push({ phase: "stop", message: safeErrorMessage(error, secrets) })
      }
    }
    if (savedTestDatabaseUrl === undefined) delete process.env.TEST_DATABASE_URL
    else process.env.TEST_DATABASE_URL = savedTestDatabaseUrl
    if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = savedDatabaseUrl
  }

  const dataset: Record<string, unknown> = {}
  for (const [name, result] of Object.entries(results)) {
    if (result && typeof result === "object") {
      const value = result as Record<string, unknown>
      dataset[name] = value.dataset ?? value.seeded ?? null
    } else {
      dataset[name] = null
    }
  }

  return {
    ok: failures.length === 0,
    generatedAt: new Date().toISOString(),
    database: databaseName ? { name: databaseName, postgresVersion } : null,
    versions: {
      node: process.version,
      v8: process.versions.v8,
      platform: `${process.platform}/${process.arch}`,
      api: apiVersion,
      postgres: postgresVersion || null,
    },
    timings: {
      totalMs: round(performance.now() - startedAll),
      eventLoopDelayResolutionMs: EVENT_LOOP_RESOLUTION_MS,
      phases: timings,
    },
    dataset,
    results,
    failures,
  }
}

const report = await main()
console.log(JSON.stringify(report, null, 2))
if (!report.ok) process.exitCode = 1
