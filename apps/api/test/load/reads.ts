import assert from "node:assert/strict"
import { sql } from "drizzle-orm"
import type { TestApi } from "../harness.ts"

const PROJECT_KEY = "LOAD"
const ISSUES = 4000
const CHAIN_TASKS = 4000
const INDEPENDENT_TASKS = 6001
const TOTAL_TASKS = CHAIN_TASKS + INDEPENDENT_TASKS
const SAMPLE_SUMMARY = 25
const SAMPLE_FULL = 10
const PAGE_LIMIT = 200

type Sample = { ms: number; bytes: number }
type CountRow = {
  issueId: string
  ready: number
  claimed: number
  waiting: number
  failed: number
  blocked: number
  approvals: number
  completed: number
}
const issueId = (n: number) =>
  `019b0000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`
const round = (value: number, digits = 2) =>
  Math.round(value * 10 ** digits) / 10 ** digits

function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[
    Math.max(
      0,
      Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
    )
  ]!
}

function summarize(samples: Sample[]) {
  const ms = samples.map((s) => s.ms),
    bytes = samples.map((s) => s.bytes)
  return {
    samples: samples.length,
    ms: {
      p50: round(percentile(ms, 50)),
      p95: round(percentile(ms, 95)),
      p99: round(percentile(ms, 99)),
    },
    bytes: {
      p50: percentile(bytes, 50),
      p95: percentile(bytes, 95),
      p99: percentile(bytes, 99),
    },
  }
}

async function timed<T>(fn: () => Promise<T>) {
  const start = performance.now(),
    value = await fn(),
    ms = performance.now() - start
  return {
    value,
    sample: { ms, bytes: Buffer.byteLength(JSON.stringify(value)) },
  }
}

const compareNumericId = (a: string, b: string) => {
  const x = BigInt(a),
    y = BigInt(b)
  return x < y ? -1 : x > y ? 1 : 0
}
function apiCounts(row: CountRow) {
  // Approvals are a subset of blocked tasks.
  const { ready, claimed, waiting, failed, blocked, completed, approvals } = row
  return {
    total: ready + claimed + waiting + failed + blocked + completed,
    completed,
    blocked,
    awaitingApproval: approvals,
  }
}

function expectedIssueOrder(sort: "priority" | "manual" | "updated_desc") {
  const numbers = Array.from({ length: ISSUES }, (_, i) => i + 1)
  const rank = (n: number) => (n - 1) % 5,
    bucket = (n: number) => Math.floor((n - 1) / 40)
  if (sort === "priority")
    numbers.sort((a, b) => rank(a) - rank(b) || bucket(b) - bucket(a) || b - a)
  else if (sort === "manual")
    numbers.sort((a, b) => b - a) // rank `a` + lpad(5000 - n): ascending rank is descending n
  else numbers.sort((a, b) => bucket(b) - bucket(a) || b - a)
  return numbers.map(issueId)
}

export async function runReadLoad(
  api: TestApi
): Promise<Record<string, unknown>> {
  const admin = await api.user("loadreadsadmin", "admin")
  const actor = await api.user("loadreadsuser")
  const project = await api
    .as(admin)
    .projects.create({ key: PROJECT_KEY, name: "Read load" })
  const actorJson = JSON.stringify({
    kind: "user",
    userId: actor.id,
    username: actor.username,
    displayName: actor.displayName,
    boardActorId: `bord:user:${actor.id}`,
  })
  await api.db.execute(sql`
    insert into bord.issues (id, project_id, number, title, description, state, priority, assignee_user_id,
      labels, due_date, estimate, needs_input, rank, board_thread_id, created_by_user_id, created_at, updated_at)
    select
      ('019b0000-0000-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid,
      ${project.id}::uuid, g, 'Load issue ' || g, 'Deterministic read load issue ' || g,
      (case when g % 25 = 0 then 'in_review' when g % 3 = 0 then 'backlog' else 'todo' end)::bord.issue_state,
      (array['urgent', 'high', 'medium', 'low', 'none']::text[])[((g - 1) % 5) + 1]::bord.priority,
      case when g % 7 = 0 then ${actor.id}::uuid else null end, '{}'::text[], null, null, false,
      'a' || lpad((5000 - g)::text, 6, '0'), nextval('bord.message_id_seq')::text, ${actor.id}::uuid,
      '2026-01-01T00:00:00Z'::timestamptz + ((g - 1) / 25) * interval '1 second',
      '2026-01-01T00:00:00Z'::timestamptz + ((g - 1) / 40) * interval '1 second'
    from generate_series(1, ${ISSUES}::int) g
  `)
  await api.db.execute(
    sql`update bord.projects set issue_seq = ${ISSUES} where id = ${project.id}::uuid`
  )
  const chainIssueId = issueId(1)
  const chainRows = await api.db.execute<{ id: string; text: string }>(sql`
    with seq as materialized (
      select g as n, nextval('bord.message_id_seq')::text as id from generate_series(1, ${CHAIN_TASKS}::int) g
    )
    insert into bord.tasks (id, issue_id, text, state, labels, created_by, last_actor, last_actor_at, created_at, updated_at)
    select seq.id, ${chainIssueId}::uuid, 'Chain task ' || seq.n,
      case when seq.n = 1 then 'ready' else 'waiting' end, '{}'::text[],
      ${actorJson}::jsonb, ${actorJson}::jsonb,
      '2026-02-01T00:00:00Z'::timestamptz + (((seq.n - 1) / 10) * interval '1 millisecond'),
      '2026-02-01T00:00:00Z'::timestamptz + (((seq.n - 1) / 10) * interval '1 millisecond'),
      '2026-02-01T00:00:00Z'::timestamptz + (((seq.n - 1) / 10) * interval '1 millisecond')
    from seq returning id, text
  `)
  const chainIds = new Array<string>(CHAIN_TASKS)
  for (const row of chainRows) {
    const match = /^Chain task (\d+)$/.exec(row.text)
    assert.ok(match, `unexpected chain task text: ${row.text}`)
    const n = Number(match[1])
    assert.ok(n >= 1 && n <= CHAIN_TASKS)
    assert.equal(chainIds[n - 1], undefined)
    chainIds[n - 1] = row.id
  }
  assert.ok(chainIds.every(Boolean))
  assert.equal(new Set(chainIds).size, CHAIN_TASKS)
  await api.db.execute(sql`
    insert into bord.task_dependencies (task_id, needs_id, position)
    select u.cur, u.prev, 0
    from unnest(${sql.param(chainIds.slice(1))}::text[], ${sql.param(chainIds.slice(0, -1))}::text[]) as u(cur, prev)
  `)
  await api.db.execute(sql`
    insert into bord.tasks (id, issue_id, text, state, labels, created_by, last_actor, last_actor_at, result, created_at, updated_at)
    select nextval('bord.message_id_seq')::text,
      ('019b0000-0000-7000-8000-' || lpad(to_hex(2 + ((g - 1) % ${ISSUES - 1})), 12, '0'))::uuid,
      'Independent task ' || g, case when g % 3 = 0 then 'completed' else 'ready' end,
      case when g % 5 = 0 then array['load=read']::text[] else '{}'::text[] end,
      ${actorJson}::jsonb, ${actorJson}::jsonb,
      '2026-03-01T00:00:00Z'::timestamptz + (g * interval '1 second'),
      case when g % 3 = 0 then 'Load completed' else null end,
      '2026-03-01T00:00:00Z'::timestamptz + (g * interval '1 second'),
      '2026-03-01T00:00:00Z'::timestamptz + (g * interval '1 second')
    from generate_series(1, ${INDEPENDENT_TASKS}::int) g
  `)
  const tableRows = await api.db.execute<CountRow>(sql`
    select issue_id::text as "issueId", ready, claimed, waiting, failed, blocked, approvals, completed
    from bord.issue_task_counts
  `)
  const aggregateRows = await api.db.execute<CountRow>(sql`
    select issue_id::text as "issueId",
      count(*) filter (where state = 'ready')::int as ready,
      count(*) filter (where state = 'claimed')::int as claimed,
      count(*) filter (where state = 'waiting')::int as waiting,
      count(*) filter (where state = 'failed')::int as failed,
      count(*) filter (where state = 'blocked')::int as blocked,
      count(*) filter (where state = 'blocked' and blocked_kind = 'approval')::int as approvals,
      count(*) filter (where state = 'completed')::int as completed
    from bord.tasks group by issue_id
  `)
  const countsByIssue = new Map<string, CountRow>(
    tableRows.map((row) => [row.issueId, row])
  )
  assert.equal(countsByIssue.size, ISSUES)
  assert.equal(aggregateRows.length, ISSUES)
  let countedTasks = 0
  for (const row of aggregateRows) {
    const stored = countsByIssue.get(row.issueId)
    assert.ok(stored, `missing issue_task_counts row for ${row.issueId}`)
    assert.deepEqual(stored, row)
    countedTasks += apiCounts(stored).total
  }
  assert.equal(countedTasks, TOTAL_TASKS)
  const client = api.as(actor)
  const summarySamples: Sample[] = [],
    fullSamples: Sample[] = []
  let summaryResult:
    Awaited<ReturnType<typeof client.pulse.summary>> | undefined
  for (let i = 0; i < SAMPLE_SUMMARY; i++) {
    const { value, sample } = await timed(() =>
      client.pulse.summary({ project: PROJECT_KEY })
    )
    summarySamples.push(sample)
    summaryResult = value
  }
  let fullResult: Awaited<ReturnType<typeof client.pulse.get>> | undefined
  for (let i = 0; i < SAMPLE_FULL; i++) {
    const { value, sample } = await timed(() =>
      client.pulse.get({ project: PROJECT_KEY })
    )
    fullSamples.push(sample)
    fullResult = value
  }
  assert.ok(summaryResult && fullResult)
  const independentCompleted = Math.floor(INDEPENDENT_TASKS / 3),
    readyReview = Math.floor(ISSUES / 25)
  const expectedSummary = {
    activeLeases: 0,
    blockedQuestions: 0,
    awaitingApproval: 0,
    readyReview,
    failedTasks: 0,
    readyTasks: 1 + INDEPENDENT_TASKS - independentCompleted,
    waitingTasks: CHAIN_TASKS - 1,
    completedTasks: independentCompleted,
    autonomyPercent: 100,
  }
  assert.deepEqual(summaryResult.summary, fullResult.summary)
  assert.deepEqual(summaryResult.summary, expectedSummary)
  assert.equal(summaryResult.attentionCount, readyReview)
  assert.equal(fullResult.attention.length, readyReview)
  assert.equal(fullResult.readyQueue.length, expectedSummary.readyTasks)
  assert.equal(fullResult.readyQueue[0]?.task.id, chainIds[0])
  assert.equal(fullResult.readyQueue[0]?.downstreamCount, CHAIN_TASKS - 1)
  assert.equal(
    fullResult.readyQueue.filter((item) => item.downstreamCount > 0).length,
    1
  )
  const issueSamples: Record<string, Sample[]> = {}
  const issuePagesPerSort = Math.ceil(ISSUES / PAGE_LIMIT)
  for (const sort of ["priority", "manual", "updated_desc"] as const) {
    const samples: Sample[] = [],
      seen: string[] = []
    let cursor: string | undefined,
      pages = 0
    for (;;) {
      assert.ok(pages < 50, "issue pagination did not terminate")
      const { value: page, sample } = await timed(() =>
        client.issues.list({
          project: [PROJECT_KEY],
          sort,
          limit: PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        })
      )
      samples.push(sample)
      pages++
      assert.ok(page.items.length <= PAGE_LIMIT)
      for (const item of page.items) {
        seen.push(item.id)
        const stored = countsByIssue.get(item.id)
        assert.ok(stored)
        assert.deepEqual(item.taskCounts, apiCounts(stored))
      }
      if (!page.nextCursor) break
      cursor = page.nextCursor
    }
    assert.equal(new Set(seen).size, ISSUES)
    assert.deepEqual(seen, expectedIssueOrder(sort))
    assert.equal(pages, issuePagesPerSort)
    issueSamples[sort] = samples
  }
  const expectedTaskIds = chainIds
    .map((id, index) => ({ id, bucket: Math.floor(index / 10) }))
    .sort((a, b) => a.bucket - b.bucket || compareNumericId(a.id, b.id))
    .map((entry) => entry.id)
  const taskSamples: Sample[] = [],
    seenTaskIds: string[] = []
  let taskCursor: string | undefined,
    taskPages = 0
  for (;;) {
    assert.ok(taskPages < 50, "task pagination did not terminate")
    const { value: page, sample } = await timed(() =>
      client.tasks.list(chainIssueId, {
        limit: PAGE_LIMIT,
        ...(taskCursor ? { cursor: taskCursor } : {}),
      })
    )
    taskSamples.push(sample)
    taskPages++
    assert.ok(page.items.length <= PAGE_LIMIT)
    for (const task of page.items) {
      assert.equal(task.issueId, chainIssueId)
      seenTaskIds.push(task.id)
    }
    if (!page.nextCursor) break
    taskCursor = page.nextCursor
  }
  assert.equal(new Set(seenTaskIds).size, CHAIN_TASKS)
  assert.deepEqual(seenTaskIds, expectedTaskIds)
  return {
    seeded: { issues: ISSUES, tasks: TOTAL_TASKS, chainTasks: CHAIN_TASKS },
    pulse: {
      summary: summarize(summarySamples),
      full: summarize(fullSamples),
      summariesMatch: true,
      attentionCount: summaryResult.attentionCount,
      chainRootDownstream: fullResult.readyQueue[0]?.downstreamCount ?? 0,
      totalTaskCounts: countedTasks,
    },
    issues: {
      count: ISSUES,
      pagesPerSort: issuePagesPerSort,
      priority: summarize(issueSamples.priority!),
      manual: summarize(issueSamples.manual!),
      updated_desc: summarize(issueSamples.updated_desc!),
      taskCountsParity: true,
    },
    tasks: {
      issueCount: CHAIN_TASKS,
      pages: taskPages,
      paging: summarize(taskSamples),
    },
  }
}
