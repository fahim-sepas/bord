import {
  CLOSED_STATES,
  type Issue,
  issueKey,
  type IssueSort,
  type IssueState,
  type ParsedBody,
  type ParsedQuery,
  type Priority,
  type Estimate,
  type TaskCounts,
} from "@bord/contracts"
import { type Db, nextMessageId, issues, projects, type IssueRow, type Tx, users } from "@bord/db"
import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  max,
  min,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import { generateKeyBetween } from "fractional-indexing"
import type { Actor } from "../auth/types.ts"
import { actorUser, isAdmin } from "../auth/types.ts"
import { reserveCreate } from "./create-requests.ts"
import { addHistory } from "./history.ts"
import { decodeCursorRecord, isTimestampText } from "./page-cursor.ts"
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts"
import { actorColumns, actorRef, actorRefOf } from "./actors.ts"
import { appendEvent } from "./events.ts"
import { canSeeProject, findProject } from "./projects.ts"
import { taskCountsForIssues } from "./tasks.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]*)$/
const MAX_ISSUE_NUMBER = 2_147_483_647

const columns = {
  issue: issues,
  projectKey: projects.key,
  creator: { id: users.id, username: users.username, displayName: users.displayName },
}

type IssueSelect = {
  issue: IssueRow
  projectKey: string
  creator: { id: string; username: string; displayName: string }
}

function select(db: Db) {
  return db
    .select(columns)
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .innerJoin(users, eq(issues.createdByUserId, users.id))
}

export function toIssue({ issue, projectKey, creator }: IssueSelect, taskCounts: TaskCounts | null = null): Issue {
  return {
    id: issue.id,
    projectId: issue.projectId,
    projectKey,
    number: issue.number,
    key: issueKey(projectKey, issue.number),
    title: issue.title,
    description: issue.description,
    state: issue.state as IssueState,
    priority: issue.priority as Priority,
    assigneeUserId: issue.assigneeUserId,
    labels: issue.labels,
    dueDate: issue.dueDate,
    estimate: issue.estimate as Estimate | null,
    needsInput: issue.needsInput,
    boardThreadId: issue.boardThreadId,
    rank: issue.rank,
    taskCounts,
    createdBy: actorRef(
      creator,
      issue.createdByAgentName ? { id: issue.createdByAgentKeyId, name: issue.createdByAgentName } : null
    ),
    archivedAt: issue.archivedAt?.toISOString() ?? null,
    createdAt: issue.createdAt.toISOString(),
    updatedAt: issue.updatedAt.toISOString(),
  }
}

function parseIssueKey(ref: string) {
  const match = KEY.exec(ref.toUpperCase())
  if (!match) return null
  const digits = match[2]!
  if (digits.length > 10) return null
  const number = Number(digits)
  if (number < 1 || number > MAX_ISSUE_NUMBER) return null
  return { key: match[1]!, number }
}

function issueWhere(ref: string): SQL {
  if (UUID.test(ref)) return eq(issues.id, ref)
  const key = parseIssueKey(ref)
  if (!key) throw notFound(`issue ${ref}`)
  return and(eq(projects.key, key.key), eq(issues.number, key.number))!
}

/** One issue by id or key (`API-12`), as the actor may see it. */
export async function getIssue(deps: { db: Db }, actor: Actor | null, ref: string): Promise<Issue> {
  const [row] = await select(deps.db).where(issueWhere(ref))
  if (!row || !canSeeProject(actor, row.issue.projectId)) throw notFound(`issue ${ref}`)
  const counts = actor ? await taskCountsForIssues(deps.db, [row.issue.id]) : null
  return toIssue(row, counts?.get(row.issue.id) ?? null)
}

/** An issue by id or key with its project's key and channel, as the actor may see it. */
export async function findIssue(db: Db, actor: Actor | null, ref: string) {
  const [row] = await db
    .select({ issue: issues, projectKey: projects.key, channel: projects.boardChannel })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(issueWhere(ref))
  if (!row || !canSeeProject(actor, row.issue.projectId)) throw notFound(`issue ${ref}`)
  return { ...row, key: issueKey(row.projectKey, row.issue.number) }
}
export type FoundIssue = Awaited<ReturnType<typeof findIssue>>

const PRIORITY_ORDER = sql`case ${issues.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`
const PRIORITY_RANK = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 } as const satisfies Record<Priority, number>
const RANK_C = sql`${issues.rank} collate "C"`

type IssueCursor =
  | { sort: "updated_desc" | "created_desc" | "created_asc"; t: string; id: string }
  | { sort: "priority"; p: number; t: string; id: string }
  | { sort: "due_date"; d: string | null; id: string }
  | { sort: "manual"; r: string; id: string }

/**
 * The filterable list, paged by opaque keyset cursors over the exact SQL sort
 * tuple (including the id tie-breaker). Cursors carry the sort and validated
 * key values, so later pages never depend on the anchor row still existing.
 */
export async function listIssues(deps: { db: Db }, actor: Actor, query: ParsedQuery<"listIssues">) {
  const where: SQL[] = [query.archived ? isNotNull(issues.archivedAt) : isNull(issues.archivedAt)]
  if (actor.kind === "agent" && actor.projectScope) where.push(eq(issues.projectId, actor.projectScope))
  if (query.project?.length) {
    const ids = query.project.filter((p) => UUID.test(p))
    const keys = query.project.filter((p) => !UUID.test(p)).map((p) => p.toUpperCase())
    where.push(
      or(ids.length ? inArray(projects.id, ids) : undefined, keys.length ? inArray(projects.key, keys) : undefined)!
    )
  }
  if (query.state?.length) where.push(inArray(issues.state, query.state))
  if (query.priority?.length) where.push(inArray(issues.priority, query.priority))
  if (query.label?.length) where.push(arrayContains(issues.labels, query.label))
  if (query.needsInput !== undefined) where.push(eq(issues.needsInput, query.needsInput))
  if (query.q) {
    const fullText = sql`${issues.search} @@ websearch_to_tsquery('english', ${query.q})`
    const key = parseIssueKey(query.q)
    where.push(key ? or(fullText, and(eq(projects.key, key.key), eq(issues.number, key.number)))! : fullText)
  }
  if (query.assignee?.length) {
    const me = actorUser(actor).id
    const ids = query.assignee.map((a) => (a === "me" ? me : a))
    const uuids = ids.filter((a) => UUID.test(a))
    const names = ids.filter((a) => a !== "none" && !UUID.test(a))
    where.push(
      or(
        ids.includes("none") ? isNull(issues.assigneeUserId) : undefined,
        uuids.length ? inArray(issues.assigneeUserId, uuids) : undefined,
        names.length
          ? inArray(
              issues.assigneeUserId,
              deps.db.select({ id: users.id }).from(users).where(inArray(users.username, names))
            )
          : undefined
      )!
    )
  }

  const sort = query.sort ?? "updated_desc"
  const order = {
    updated_desc: [desc(issues.updatedAt), desc(issues.id)],
    created_desc: [desc(issues.createdAt), desc(issues.id)],
    created_asc: [asc(issues.createdAt), asc(issues.id)],
    priority: [asc(PRIORITY_ORDER), desc(issues.updatedAt), desc(issues.id)],
    due_date: [sql`${issues.dueDate} asc nulls last`, desc(issues.id)],
    manual: [asc(RANK_C), asc(issues.id)],
  }[sort]
  const cursor = query.cursor ? decodeCursor(query.cursor, sort) : null
  if (cursor) where.push(cursorWhere(cursor))

  const limit = query.limit ?? 50
  const rows = await deps.db
    .select({
      ...columns,
      // JS Dates stop at milliseconds; the cursor needs Postgres' full microseconds.
      createdAtText: sql<string>`${issues.createdAt}::text`,
      updatedAtText: sql<string>`${issues.updatedAt}::text`,
    })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .innerJoin(users, eq(issues.createdByUserId, users.id))
    .where(and(...where))
    .orderBy(...order)
    .limit(limit + 1)
  const shown = rows.slice(0, limit)
  const counts = await taskCountsForIssues(
    deps.db,
    shown.map((row) => row.issue.id)
  )
  const last = shown.at(-1)
  return {
    items: shown.map((row) => toIssue(row, counts.get(row.issue.id) ?? null)),
    nextCursor: rows.length > limit && last ? encodeCursor(cursorFromRow(sort, last)) : null,
  }
}

function cursorFromRow(
  sort: IssueSort,
  row: {
    issue: Pick<IssueRow, "id" | "priority" | "dueDate" | "rank">
    createdAtText: string
    updatedAtText: string
  }
): IssueCursor {
  const id = row.issue.id
  switch (sort) {
    case "updated_desc":
      return { sort, t: row.updatedAtText, id }
    case "created_desc":
    case "created_asc":
      return { sort, t: row.createdAtText, id }
    case "priority":
      return {
        sort,
        p: PRIORITY_RANK[row.issue.priority as Priority],
        t: row.updatedAtText,
        id,
      }
    case "due_date":
      return { sort, d: row.issue.dueDate ?? null, id }
    case "manual":
      return { sort, r: row.issue.rank, id }
  }
}

function cursorWhere(cursor: IssueCursor): SQL {
  switch (cursor.sort) {
    case "updated_desc":
      return sql`(${issues.updatedAt}, ${issues.id}) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`
    case "created_desc":
      return sql`(${issues.createdAt}, ${issues.id}) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)`
    case "created_asc":
      return sql`(${issues.createdAt}, ${issues.id}) > (${cursor.t}::timestamptz, ${cursor.id}::uuid)`
    case "priority":
      return sql`(
        (${PRIORITY_ORDER}) > ${cursor.p}::int
        or (
          (${PRIORITY_ORDER}) = ${cursor.p}::int
          and (${issues.updatedAt}, ${issues.id}) < (${cursor.t}::timestamptz, ${cursor.id}::uuid)
        )
      )`
    case "due_date":
      return cursor.d === null
        ? sql`(${issues.dueDate} is null and ${issues.id} < ${cursor.id}::uuid)`
        : sql`(
            ${issues.dueDate} > ${cursor.d}::date
            or (${issues.dueDate} = ${cursor.d}::date and ${issues.id} < ${cursor.id}::uuid)
            or ${issues.dueDate} is null
          )`
    case "manual":
      return sql`(
        (${issues.rank} collate "C", ${issues.id}) > (${cursor.r}::text collate "C", ${cursor.id}::uuid)
      )`
  }
}

export async function createIssue(
  deps: { db: Db },
  actor: Actor,
  input: ParsedBody<"createIssue">,
  requestKey?: string
): Promise<Issue> {
  const project = await findProject(deps.db, actor, input.project)
  if (project.archivedAt) throw new ApiError("conflict", `project ${project.key} is archived`)
  if (actor.kind === "agent" && (input.state === "done" || input.state === "canceled")) {
    throw forbidden("agents can't create issues in done or canceled")
  }
  if (input.assigneeUserId) await assertHuman(deps.db, input.assigneeUserId)
  const who = actorColumns(actor)

  const id = await deps.db.transaction(async (tx) => {
    const reservation = await reserveCreate(tx, actor, "issue", project.id, input, requestKey)
    if (reservation?.replay) return reservation.id
    const [seq] = await tx
      .update(projects)
      .set({ issueSeq: sql`${projects.issueSeq} + 1` })
      .where(and(eq(projects.id, project.id), isNull(projects.archivedAt)))
      .returning({ number: projects.issueSeq })
    if (!seq) throw new ApiError("conflict", `project ${project.key} is archived`)
    const number = seq.number
    // New issues go on top of the board's columns. The seq update above locks
    // the project row, so creates in a project don't race for the same key.
    const [top] = await tx
      .select({ rank: min(issues.rank) })
      .from(issues)
      .where(eq(issues.projectId, project.id))
    const [row] = await tx
      .insert(issues)
      .values({
        id: reservation?.id,
        projectId: project.id,
        number,
        boardThreadId: await nextMessageId(tx),
        title: input.title,
        description: input.description,
        state: input.state,
        priority: input.priority,
        assigneeUserId: input.assigneeUserId,
        labels: [...new Set(input.labels)],
        dueDate: input.dueDate,
        estimate: input.estimate,
        rank: generateKeyBetween(null, top?.rank ?? null),
        createdByUserId: who.userId,
        createdByAgentKeyId: who.agentKeyId,
        createdByAgentName: who.agentName,
      })
      .returning()
    const issue = row!
    const messageId = await addHistory(tx, project.id, issue.id, {
      id: issue.boardThreadId!,
      kind: "issue_created",
      actor: actorRefOf(actor),
      at: issue.createdAt.toISOString(),
    })
    await appendEvent(tx, {
      type: "issue.created",
      actor,
      projectId: project.id,
      issueId: issue.id,
      messageId,
      data: { changes: { assigneeUserId: { from: null, to: issue.assigneeUserId } } },
    })
    return issue.id
  })
  return getIssue(deps, actor, id)
}

/** One field's change, as the Issue shape has the values. */
export type Changes = Record<string, { from: unknown; to: unknown }>

const sameLabels = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i])

export async function updateIssue(
  deps: { db: Db },
  actor: Actor,
  ref: string,
  input: ParsedBody<"updateIssue">
): Promise<Issue> {
  const found = await findIssue(deps.db, actor, ref)
  if (actor.kind === "agent" && input.state && (CLOSED_STATES as readonly string[]).includes(input.state)) {
    throw forbidden(`agents can't move an issue to ${input.state}: ask a person`)
  }
  if (input.assigneeUserId) await assertHuman(deps.db, input.assigneeUserId)

  await deps.db.transaction(async (tx) => {
    const [current] = await tx.select().from(issues).where(eq(issues.id, found.issue.id)).for("update")
    if (!current) throw notFound(`issue ${ref}`)
    if (current.archivedAt) throw new ApiError("conflict", `${found.key} is archived: restore it before editing`)

    const next = { ...input, ...(input.labels ? { labels: [...new Set(input.labels)] } : {}) }
    const changes: Changes = {}
    for (const field of [
      "title",
      "description",
      "state",
      "priority",
      "assigneeUserId",
      "dueDate",
      "estimate",
    ] as const) {
      if (next[field] === undefined) continue
      const from = current[field] as unknown
      if (from !== next[field]) changes[field] = { from, to: next[field] }
    }
    if (next.labels && !sameLabels(current.labels, next.labels))
      changes.labels = { from: current.labels, to: next.labels }
    if (Object.keys(changes).length === 0) return

    const set = Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.to]))
    await tx.update(issues).set(set).where(eq(issues.id, current.id))
    await postIssueEvent(tx, actor, found, "issue.updated", changes)
  })
  return getIssue(deps, actor, found.issue.id)
}

/**
 * Places an issue on the board: right after `after` (else right before
 * `before`), in `state`'s column. Ranks are one sequence per project and
 * unique, so the issue's new rank goes between `after`'s and the next rank in
 * the whole project, not the next card the client saw: issues in other
 * columns, or hidden by a filter, sit between a column's cards. Only this row
 * changes. Commit the rank and state atomically. Only edits enter history.
 */
export async function moveIssue(
  deps: { db: Db },
  actor: Actor,
  ref: string,
  input: ParsedBody<"moveIssue">
): Promise<Issue> {
  const found = await findIssue(deps.db, actor, ref)
  const neighbour = async (other: string | null | undefined) => {
    if (other == null) return null
    const n = await findIssue(deps.db, actor, other).catch((error: unknown) => {
      if (error instanceof ApiError && error.code === "not_found") return null
      throw error
    })
    if (!n || n.issue.projectId !== found.issue.projectId)
      throw badRequest(`${other} isn't an issue in ${found.projectKey}`)
    if (n.issue.id === found.issue.id) throw badRequest(`can't place ${found.key} next to itself`)
    return n.issue.id
  }
  const afterId = await neighbour(input.after)
  const beforeId = await neighbour(input.before)
  if (found.issue.archivedAt) throw new ApiError("conflict", `${found.key} is archived: restore it before moving it`)
  if (actor.kind === "agent" && input.state && (CLOSED_STATES as readonly string[]).includes(input.state)) {
    throw forbidden(`agents can't move an issue to ${input.state}: ask a person`)
  }

  if (afterId !== null || beforeId !== null) {
    await deps.db.transaction(async (tx) => {
      // One move (or create) at a time per project: each reads the ranks the last one wrote.
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, found.issue.projectId))
        .for("no key update")
      const [current] = await tx
        .select({ id: issues.id, archivedAt: issues.archivedAt, state: issues.state })
        .from(issues)
        .where(eq(issues.id, found.issue.id))
        .for("update")
      if (!current) throw notFound(`issue ${ref}`)
      if (current.archivedAt) throw new ApiError("conflict", `${found.key} is archived: restore it before moving it`)
      const rankOf = async (id: string) => {
        const [row] = await tx.select({ rank: issues.rank }).from(issues).where(eq(issues.id, id))
        if (!row) throw new ApiError("conflict", "neighbour issue was deleted while moving: try again")
        return row.rank
      }
      const others = and(eq(issues.projectId, found.issue.projectId), ne(issues.id, found.issue.id))
      // Compared under the column's COLLATE "C": the same order as JS `<`, which generateKeyBetween uses.
      let a: string | null
      let b: string | null
      if (afterId !== null) {
        a = await rankOf(afterId)
        const [next] = await tx
          .select({ rank: min(issues.rank) })
          .from(issues)
          .where(and(others, gt(issues.rank, a)))
        b = next?.rank ?? null
      } else {
        b = await rankOf(beforeId!)
        const [prev] = await tx
          .select({ rank: max(issues.rank) })
          .from(issues)
          .where(and(others, lt(issues.rank, b)))
        a = prev?.rank ?? null
      }
      const rank = generateKeyBetween(a, b)
      if (input.state !== undefined && input.state !== current.state) {
        await tx.update(issues).set({ rank, state: input.state }).where(eq(issues.id, current.id))
        await postIssueEvent(tx, actor, found, "issue.updated", { state: { from: current.state, to: input.state } })
      } else {
        await tx
          .update(issues)
          .set({ rank, updatedAt: sql`${issues.updatedAt}` })
          .where(eq(issues.id, current.id))
      }
    })
  } else if (input.state !== undefined) {
    return updateIssue(deps, actor, found.issue.id, { state: input.state })
  }
  return getIssue(deps, actor, found.issue.id)
}

/** Archives (or restores) an issue. People only: agents can't archive. */
export async function archiveIssue(deps: { db: Db }, actor: Actor, ref: string, archived: boolean): Promise<Issue> {
  const found = await findIssue(deps.db, actor, ref)
  if (actor.kind === "agent") throw forbidden("agents can't archive or restore issues")

  await deps.db.transaction(async (tx) => {
    const [current] = await tx.select().from(issues).where(eq(issues.id, found.issue.id)).for("update")
    if (!current) throw notFound(`issue ${ref}`)
    if ((current.archivedAt !== null) === archived) return
    const archivedAt = archived ? new Date() : null
    await tx.update(issues).set({ archivedAt }).where(eq(issues.id, current.id))
    const changes = {
      archivedAt: { from: current.archivedAt?.toISOString() ?? null, to: archivedAt?.toISOString() ?? null },
    }
    await postIssueEvent(tx, actor, found, archived ? "issue.archived" : "issue.updated", changes)
  })
  return getIssue(deps, actor, found.issue.id)
}

export async function deleteIssue(deps: { db: Db }, actor: Actor, ref: string) {
  if (!isAdmin(actor)) throw forbidden("admins only")
  const found = await findIssue(deps.db, actor, ref)
  await deps.db.transaction(async (tx) => {
    // Finish cascades before taking the stream publication lock.
    const [current] = await tx.delete(issues).where(eq(issues.id, found.issue.id)).returning({ id: issues.id })
    if (!current) throw notFound(`issue ${ref}`)
    await postIssueEvent(tx, actor, found, "issue.deleted", { key: { from: found.key, to: null } })
  })
}

async function assertHuman(db: Db | Tx, userId: string) {
  const [user] = await db
    .select({ id: users.id, deactivatedAt: users.deactivatedAt })
    .from(users)
    .where(eq(users.id, userId))
  if (!user) throw badRequest(`assignee ${userId} is not a person: issues are assigned to people, never agents`)
  if (user.deactivatedAt) throw badRequest(`assignee ${userId} is deactivated`)
}

async function postIssueEvent(
  tx: Tx,
  actor: Actor,
  found: FoundIssue,
  type: "issue.updated" | "issue.archived" | "issue.deleted",
  changes: Changes
) {
  const messageId = await addHistory(
    tx,
    found.issue.projectId,
    found.issue.id,
    {
      kind: "issue_updated",
      actor: actorRefOf(actor),
      changes: Object.entries(changes).map(([field, change]) => ({ field, ...change })),
      note: null,
    },
    type === "issue.deleted" ? { key: found.projectKey, number: found.issue.number } : undefined
  )
  await appendEvent(tx, {
    type,
    actor,
    projectId: found.issue.projectId,
    issueId: found.issue.id,
    messageId,
    data: { changes },
  })
}

function encodeCursor({ sort, ...key }: IssueCursor) {
  return Buffer.from(JSON.stringify({ v: 1, sort, ...key })).toString("base64url")
}

function decodeCursor(cursor: string, sort: IssueSort): IssueCursor {
  const value = decodeCursorRecord(cursor)
  if (value.v !== 1 || value.sort !== sort) throw badRequest("invalid cursor")

  switch (sort) {
    case "updated_desc":
    case "created_desc":
    case "created_asc":
      if (
        !hasOnlyKeys(value, ["v", "sort", "t", "id"]) ||
        !isTimestampText(value.t) ||
        !isUuid(value.id)
      ) {
        throw badRequest("invalid cursor")
      }
      return { sort, t: value.t, id: value.id }
    case "priority":
      if (
        !hasOnlyKeys(value, ["v", "sort", "p", "t", "id"]) ||
        typeof value.p !== "number" ||
        !Number.isInteger(value.p) ||
        value.p < 0 ||
        value.p > 4 ||
        !isTimestampText(value.t) ||
        !isUuid(value.id)
      ) {
        throw badRequest("invalid cursor")
      }
      return { sort, p: value.p, t: value.t, id: value.id }
    case "due_date":
      if (
        !hasOnlyKeys(value, ["v", "sort", "d", "id"]) ||
        (value.d !== null && !isDateOnly(value.d)) ||
        !isUuid(value.id)
      ) {
        throw badRequest("invalid cursor")
      }
      return { sort, d: value.d, id: value.id }
    case "manual":
      if (
        !hasOnlyKeys(value, ["v", "sort", "r", "id"]) ||
        typeof value.r !== "string" ||
        value.r.length === 0 ||
        value.r.length > 1024 ||
        value.r.includes("\0") ||
        !isUuid(value.id)
      ) {
        throw badRequest("invalid cursor")
      }
      return { sort, r: value.r, id: value.id }
  }
}

const UUID_CURSOR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]) {
  const actual = Object.keys(value)
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_CURSOR.test(value)
}

function isDateOnly(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = DATE_ONLY.exec(value)
  if (!match) return false
  return validDate(Number(match[1]), Number(match[2]), Number(match[3]))
}

function validDate(year: number, month: number, day: number) {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31
  return day <= days
}
