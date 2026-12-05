import {
  type Issue,
  issueKey,
  type IssueState,
  type ParsedBody,
  type ParsedQuery,
  type Priority,
  type Estimate,
} from "@bord/contracts"
import { type Db, issues, projects, type IssueRow, users } from "@bord/db"
import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  sql,
} from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import type { BoardService } from "../board/index.ts"
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts"
import { actorColumns, actorRef } from "./actors.ts"
import { appendEvent } from "./events.ts"
import { canSeeProject, findProject } from "./projects.ts"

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
  creator: { id: users.id, username: users.username, displayName: users.displayName },
}

type IssueSelect = { issue: IssueRow; projectKey: string; creator: { id: string; username: string; displayName: string } }

function select(db: Db) {
  return db
    .select(columns)
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .innerJoin(users, eq(issues.createdByUserId, users.id))
}

export function toIssue({ issue, projectKey, creator }: IssueSelect): Issue {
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
    createdBy: actorRef(
      creator,
      issue.createdByAgentName ? { id: issue.createdByAgentKeyId, name: issue.createdByAgentName } : null
    ),
    archivedAt: issue.archivedAt?.toISOString() ?? null,
    createdAt: issue.createdAt.toISOString(),
    updatedAt: issue.updatedAt.toISOString(),
  }
}

/** One issue by id or key (`API-12`), as the actor may see it. */
export async function getIssue(db: Db, actor: Actor | null, ref: string): Promise<Issue> {
  let where: SQL
  if (UUID.test(ref)) where = eq(issues.id, ref)
  else {
    const m = KEY.exec(ref.toUpperCase())
    if (!m) throw notFound(`issue ${ref}`)
    where = and(eq(projects.key, m[1]!), eq(issues.number, Number(m[2])))!
  }
  const [row] = await select(db).where(where)
  if (!row || !canSeeProject(actor, row.issue.projectId)) throw notFound(`issue ${ref}`)
  return toIssue(row)
}

const PRIORITY_ORDER = sql`case ${issues.priority} when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end`

/**
 * The filterable list. Cursors are opaque (an offset today); keep them that
 * way so this can move to keyset paging without a contract change.
 */
export async function listIssues(db: Db, actor: Actor, query: ParsedQuery<"listIssues">) {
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
          ? inArray(issues.assigneeUserId, db.select({ id: users.id }).from(users).where(inArray(users.username, names)))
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
  }[query.sort ?? "updated_desc"]

  const limit = query.limit ?? 50
  const offset = decodeCursor(query.cursor)
  const rows = await select(db)
    .where(and(...where))
    .orderBy(...order)
    .limit(limit + 1)
    .offset(offset)
  return {
    items: rows.slice(0, limit).map(toIssue),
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
  if (input.assigneeUserId) {
    const [assignee] = await deps.db.select({ id: users.id }).from(users).where(eq(users.id, input.assigneeUserId))
    if (!assignee) throw badRequest(`assignee ${input.assigneeUserId} is not a user`)
  }
  const who = actorColumns(actor)

  const id = await deps.db.transaction(async (tx) => {
    const [seq] = await tx
      .update(projects)
      .set({ issueSeq: sql`${projects.issueSeq} + 1` })
      .where(eq(projects.id, project.id))
      .returning({ number: projects.issueSeq })
    const number = seq!.number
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
  return getIssue(deps.db, actor, id)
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
