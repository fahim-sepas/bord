import {
  CLOSED_STATES,
  type Issue,
  issueKey,
  type IssueState,
  type ParsedBody,
  type ParsedQuery,
  type Priority,
  type Estimate,
  type TaskCounts,
} from "@bord/contracts"
import { type Db, issues, projects, type IssueRow, type Tx, users } from "@bord/db"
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
import type { BoardService } from "../board/index.ts"
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts"
import { actorColumns, actorRef } from "./actors.ts"
import { appendEvent } from "./events.ts"
import { canSeeProject, findProject } from "./projects.ts"
import { taskCountsForIssues } from "./tasks.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]*)$/

/** Labels on an issue's root message in board. `bord.` keys are ours. */
export const ISSUE_THREAD_LABELS = (issue: { id: string; key: string }) => ({
  "bord.kind": "issue",
  "bord.issue": issue.id,
  "bord.key": issue.key,
})

const columns = {
  issue: issues,
  projectKey: projects.key,
  projectChannel: projects.boardChannel,
  creator: { id: users.id, username: users.username, displayName: users.displayName },
}

type IssueSelect = {
  issue: IssueRow
  projectKey: string
  projectChannel: string
  creator: { id: string; username: string; displayName: string }
}

function select(db: Db) {
  return db
    .select(columns)
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .innerJoin(users, eq(issues.createdByUserId, users.id))
}

export function toIssue(
  { issue, projectKey, creator }: IssueSelect,
  taskCounts: TaskCounts | null = null
): Issue {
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

function issueWhere(ref: string): SQL {
  if (UUID.test(ref)) return eq(issues.id, ref)
  const m = KEY.exec(ref.toUpperCase())
  if (!m) throw notFound(`issue ${ref}`)
  return and(eq(projects.key, m[1]!), eq(issues.number, Number(m[2])))!
}

/** One issue by id or key (`API-12`), as the actor may see it. */
export async function getIssue(
  deps: { db: Db; board: BoardService },
  actor: Actor | null,
  ref: string
): Promise<Issue> {
  const [row] = await select(deps.db).where(issueWhere(ref))
  if (!row || !canSeeProject(actor, row.issue.projectId)) throw notFound(`issue ${ref}`)
  const counts = actor
    ? await taskCountsForIssues(deps.board, actor, [{ id: row.issue.id, channel: row.projectChannel }])
    : null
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

/**
 * The filterable list. Cursors are opaque (an offset today); keep them that
 * way so this can move to keyset paging without a contract change.
 */
export async function listIssues(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  query: ParsedQuery<"listIssues">
) {
  const where: SQL[] = [query.archived ? isNotNull(issues.archivedAt) : isNull(issues.archivedAt)]
  if (actor.kind === "agent" && actor.projectScope) where.push(eq(issues.projectId, actor.projectScope))
  if (query.project?.length) {
    const ids = query.project.filter((p) => UUID.test(p))
    const keys = query.project.filter((p) => !UUID.test(p)).map((p) => p.toUpperCase())
    where.push(or(ids.length ? inArray(projects.id, ids) : undefined, keys.length ? inArray(projects.key, keys) : undefined)!)
  }
  if (query.state?.length) where.push(inArray(issues.state, query.state))
  if (query.priority?.length) where.push(inArray(issues.priority, query.priority))
  if (query.label?.length) where.push(arrayContains(issues.labels, query.label))
  if (query.needsInput !== undefined) where.push(eq(issues.needsInput, query.needsInput))
  if (query.q) where.push(sql`${issues.search} @@ websearch_to_tsquery('english', ${query.q})`)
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
          ? inArray(issues.assigneeUserId, deps.db.select({ id: users.id }).from(users).where(inArray(users.username, names)))
          : undefined
      )!
    )
  }

  const order = {
    updated_desc: [desc(issues.updatedAt), desc(issues.id)],
    created_desc: [desc(issues.createdAt), desc(issues.id)],
    created_asc: [asc(issues.createdAt), asc(issues.id)],
    priority: [asc(PRIORITY_ORDER), desc(issues.updatedAt), desc(issues.id)],
    due_date: [sql`${issues.dueDate} asc nulls last`, desc(issues.id)],
    manual: [asc(issues.rank), asc(issues.id)],
  }[query.sort ?? "updated_desc"]

  const limit = query.limit ?? 50
  const offset = decodeCursor(query.cursor)
  const rows = await select(deps.db)
    .where(and(...where))
    .orderBy(...order)
    .limit(limit + 1)
    .offset(offset)
  const shown = rows.slice(0, limit)
  const counts = await taskCountsForIssues(
    deps.board,
    actor,
    shown.map((row) => ({ id: row.issue.id, channel: row.projectChannel }))
  )
  return {
    items: shown.map((row) => toIssue(row, counts.get(row.issue.id) ?? null)),
    nextCursor: rows.length > limit ? encodeCursor(offset + limit) : null,
  }
}

/**
 * Creates the issue and its board thread in one transaction: the issue row
 * gets its per-project number, the thread is posted to the project's channel
 * *as the caller*, and its root id is stored. If board refuses, nothing is kept.
 */
export async function createIssue(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  input: ParsedBody<"createIssue">
): Promise<Issue> {
  const project = await findProject(deps.db, actor, input.project)
  if (project.archivedAt) throw new ApiError("conflict", `project ${project.key} is archived`)
  if (actor.kind === "agent" && (input.state === "done" || input.state === "canceled")) {
    throw forbidden("agents can't create issues in done or canceled")
  }
  if (input.assigneeUserId) await assertHuman(deps.db, input.assigneeUserId)
  const who = actorColumns(actor)

  const id = await deps.db.transaction(async (tx) => {
    const [seq] = await tx
      .update(projects)
      .set({ issueSeq: sql`${projects.issueSeq} + 1` })
      .where(eq(projects.id, project.id))
      .returning({ number: projects.issueSeq })
    const number = seq!.number
    // New issues go on top of the board's columns. The seq update above locks
    // the project row, so creates in a project don't race for the same key.
    const [top] = await tx
      .select({ rank: min(issues.rank) })
      .from(issues)
      .where(eq(issues.projectId, project.id))
    const [row] = await tx
      .insert(issues)
      .values({
        projectId: project.id,
        number,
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
    const key = issueKey(project.key, number)
    const root = await deps.board.gateway.as(actor).post(project.boardChannel, {
      text: threadRootText(key, issue.title, issue.description),
      labels: ISSUE_THREAD_LABELS({ id: issue.id, key }),
      key: `bord-issue-${issue.id}`,
    })
    await tx.update(issues).set({ boardThreadId: root.id }).where(eq(issues.id, issue.id))
    await appendEvent(tx, { type: "issue.created", actor, projectId: project.id, issueId: issue.id, messageId: root.id })
    return issue.id
  })
  return getIssue(deps, actor, id)
}

/** One field's change, as the Issue shape has the values. */
export type Changes = Record<string, { from: unknown; to: unknown }>

/** Board label on event messages we post into an issue's thread. */
export const EVENT_LABEL = "bord.event"

const sameLabels = (a: string[], b: string[]) => a.length === b.length && a.every((l, i) => l === b[i])

/**
 * Edits an issue. In one transaction: lock the row, diff, write, post the
 * edit into the issue's thread *as the caller* (labelled
 * `bord.event=issue.updated`), and append `issue.updated` with the diff and
 * the message id. If board refuses the post, nothing changes. An edit that
 * changes nothing posts and appends nothing.
 */
export async function updateIssue(
  deps: { db: Db; board: BoardService },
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
    for (const field of ["title", "description", "state", "priority", "assigneeUserId", "dueDate", "estimate"] as const) {
      if (next[field] === undefined) continue
      const from = current[field] as unknown
      if (from !== next[field]) changes[field] = { from, to: next[field] }
    }
    if (next.labels && !sameLabels(current.labels, next.labels)) changes.labels = { from: current.labels, to: next.labels }
    if (Object.keys(changes).length === 0) return

    const set = Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.to]))
    await tx.update(issues).set(set).where(eq(issues.id, current.id))
    await postIssueEvent(deps, tx, actor, found, "issue.updated", changes)
  })
  return getIssue(deps, actor, found.issue.id)
}

/**
 * Places an issue on the board: right after `after` (else right before
 * `before`), in `state`'s column. Ranks are one sequence per project and
 * unique, so the issue's new rank goes between `after`'s and the next rank in
 * the whole project, not the next card the client saw: issues in other
 * columns, or hidden by a filter, sit between a column's cards. Only this row
 * changes. A state change is an ordinary edit (posted to the thread, with
 * `issue.updated`), made after the rank so anything that refetches on that
 * event sees both. A reorder alone isn't posted or logged: it's the board's
 * layout, not the issue's history.
 */
export async function moveIssue(
  deps: { db: Db; board: BoardService },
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
    if (!n || n.issue.projectId !== found.issue.projectId) throw badRequest(`${other} isn't an issue in ${found.projectKey}`)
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
      await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, found.issue.projectId)).for("update")
      const [current] = await tx
        .select({ id: issues.id, archivedAt: issues.archivedAt })
        .from(issues)
        .where(eq(issues.id, found.issue.id))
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
        const [next] = await tx.select({ rank: min(issues.rank) }).from(issues).where(and(others, gt(issues.rank, a)))
        b = next?.rank ?? null
      } else {
        b = await rankOf(beforeId!)
        const [prev] = await tx.select({ rank: max(issues.rank) }).from(issues).where(and(others, lt(issues.rank, b)))
        a = prev?.rank ?? null
      }
      // `updatedAt` stays: a reorder isn't an edit, so it shouldn't float the issue in "recently updated".
      await tx
        .update(issues)
        .set({ rank: generateKeyBetween(a, b), updatedAt: sql`${issues.updatedAt}` })
        .where(eq(issues.id, found.issue.id))
    })
  }
  if (input.state !== undefined && input.state !== found.issue.state) {
    return updateIssue(deps, actor, found.issue.id, { state: input.state })
  }
  return getIssue(deps, actor, found.issue.id)
}

/** Archives (or restores) an issue. People only: agents can't archive. */
export async function archiveIssue(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  ref: string,
  archived: boolean
): Promise<Issue> {
  const found = await findIssue(deps.db, actor, ref)
  if (actor.kind === "agent") throw forbidden("agents can't archive or restore issues")

  await deps.db.transaction(async (tx) => {
    const [current] = await tx.select().from(issues).where(eq(issues.id, found.issue.id)).for("update")
    if (!current) throw notFound(`issue ${ref}`)
    if ((current.archivedAt !== null) === archived) return
    const archivedAt = archived ? new Date() : null
    await tx.update(issues).set({ archivedAt }).where(eq(issues.id, current.id))
    const changes = { archivedAt: { from: current.archivedAt?.toISOString() ?? null, to: archivedAt?.toISOString() ?? null } }
    await postIssueEvent(deps, tx, actor, found, archived ? "issue.archived" : "issue.updated", changes)
    const root = current.boardThreadId
    if (root) {
      const gateway = deps.board.gateway.as(actor)
      await (archived ? gateway.labels(root, { set: { "bord.archived": "true" } }) : gateway.labels(root, { unset: ["bord.archived"] }))
    }
  })
  return getIssue(deps, actor, found.issue.id)
}

/**
 * Hard delete (admins). The row goes, with its relations and inbox items; the
 * board thread stays as the record: its root is labelled `bord.deleted=true`,
 * a closing event message is posted, and the issue's open tasks are canceled
 * so no agent picks them up. Appends `issue.deleted`.
 */
export async function deleteIssue(deps: { db: Db; board: BoardService }, actor: Actor, ref: string) {
  if (!isAdmin(actor)) throw forbidden("admins only")
  const found = await findIssue(deps.db, actor, ref)
  const gateway = deps.board.gateway.as(actor)

  await deps.db.transaction(async (tx) => {
    const [gone] = await tx.delete(issues).where(eq(issues.id, found.issue.id)).returning({ id: issues.id })
    if (!gone) throw notFound(`issue ${ref}`)
    let messageId: string | null = null
    const root = found.issue.boardThreadId
    if (root) {
      const message = await gateway.reply(root, {
        text: `Deleted **${found.key}** ${found.issue.title}`,
        labels: { [EVENT_LABEL]: "issue.deleted" },
        key: `bord-issue-deleted-${found.issue.id}`,
      })
      messageId = message.id
      await gateway.labels(root, { set: { "bord.deleted": "true" } })
    }
    await appendEvent(tx, {
      type: "issue.deleted",
      actor,
      projectId: found.issue.projectId,
      issueId: found.issue.id,
      messageId,
      data: { changes: { key: { from: found.key, to: null } } },
    })
  })

  // Best effort, after the delete has committed: open tasks of a gone issue.
  try {
    const open = await gateway.tasks.list({ channel: found.channel, label: [`bord.issue=${found.issue.id}`] })
    for (const t of open.tasks) {
      await gateway.tasks.cancel(t.message.id, { reason: `issue ${found.key} was deleted` }).catch(() => {})
    }
  } catch (error) {
    console.error(`deleteIssue: couldn't cancel the tasks of ${found.key}`, error)
  }
}

async function assertHuman(db: Db | Tx, userId: string) {
  const [user] = await db
    .select({ id: users.id, deactivatedAt: users.deactivatedAt })
    .from(users)
    .where(eq(users.id, userId))
  if (!user) throw badRequest(`assignee ${userId} is not a person: issues are assigned to people, never agents`)
  if (user.deactivatedAt) throw badRequest(`assignee ${userId} is deactivated`)
}

/**
 * Posts an edit into the issue's thread as the caller, then appends the
 * event with the diff and that message's id (getTimeline joins them).
 */
async function postIssueEvent(
  deps: { db: Db; board: BoardService },
  tx: Tx,
  actor: Actor,
  found: FoundIssue,
  type: "issue.updated" | "issue.archived",
  changes: Changes
) {
  let messageId: string | null = null
  if (found.issue.boardThreadId) {
    const text = await describeChanges(tx, found.key, changes)
    const message = await deps.board.gateway.as(actor).reply(found.issue.boardThreadId, {
      text,
      labels: { [EVENT_LABEL]: type },
    })
    messageId = message.id
  }
  await appendEvent(tx, {
    type,
    actor,
    projectId: found.issue.projectId,
    issueId: found.issue.id,
    messageId,
    data: { changes },
  })
}

const FIELD_NAMES: Record<string, string> = {
  title: "title",
  description: "description",
  state: "state",
  priority: "priority",
  assigneeUserId: "assignee",
  labels: "labels",
  dueDate: "due date",
  estimate: "estimate",
}

/** The human-readable edit, as people reading the thread on board see it. */
export async function describeChanges(db: Db | Tx, key: string, changes: Changes): Promise<string> {
  if ("archivedAt" in changes) return `${changes.archivedAt!.to ? "Archived" : "Restored"} **${key}**`
  const ids = [changes.assigneeUserId?.from, changes.assigneeUserId?.to].filter((v): v is string => typeof v === "string")
  const names = new Map(
    (ids.length ? await db.select({ id: users.id, username: users.username }).from(users).where(inArray(users.id, ids)) : []).map(
      (u) => [u.id, u.username]
    )
  )
  const show = (field: string, value: unknown) => {
    if (value === null || value === undefined) return "none"
    if (field === "assigneeUserId") return names.get(value as string) ?? "unknown user"
    if (field === "title") return `"${String(value)}"`
    return `\`${String(value)}\``
  }
  const lines = Object.entries(changes).map(([field, { from, to }]) => {
    const name = FIELD_NAMES[field] ?? field
    if (field === "description") return `- ${name} edited`
    if (field === "labels") {
      const before = new Set(from as string[])
      const after = new Set(to as string[])
      const added = [...after].filter((l) => !before.has(l)).map((l) => `+\`${l}\``)
      const removed = [...before].filter((l) => !after.has(l)).map((l) => `−\`${l}\``)
      return `- ${name}: ${[...added, ...removed].join(" ") || "reordered"}`
    }
    return `- ${name}: ${show(field, from)} → ${show(field, to)}`
  })
  const text = `Updated **${key}**\n${lines.join("\n")}`
  return text.length > 10_000 ? `${text.slice(0, 9_990)}\n…` : text
}

/** The thread root: what someone reading the channel on board sees. */
export function threadRootText(key: string, title: string, description: string) {
  const text = `**${key}** ${title}${description ? `\n\n${description}` : ""}`
  return text.length > 10_000 ? `${text.slice(0, 9_990)}\n\n…` : text
}

function encodeCursor(offset: number) {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url")
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  try {
    const { o } = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { o: unknown }
    if (typeof o === "number" && Number.isInteger(o) && o >= 0) return o
  } catch {}
  throw badRequest("invalid cursor")
}
