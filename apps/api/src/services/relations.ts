import {
  type IssueRelation,
  issueKey,
  type IssueState,
  type ParsedBody,
  type RelationChange,
  type RelationType,
  type RelationView,
} from "@bord/contracts"
import { type Db, type IssueRelationRow, type Tx, issueRelations, issues, projects, users } from "@bord/db"
import { and, asc, eq, inArray, or } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { ApiError, badRequest, notFound } from "../http/errors.ts"
import { actorColumns, actorRef } from "./actors.ts"
import { appendEvent } from "./events.ts"
import { findIssue } from "./issues.ts"
import { canSeeProject } from "./projects.ts"

/** How a stored relation reads from `issueId`'s side, and the issue on the other side. */
function view(row: IssueRelationRow, issueId: string): { type: RelationView; otherId: string } {
  const outgoing = row.fromIssueId === issueId
  const otherId = outgoing ? row.toIssueId : row.fromIssueId
  if (row.type === "relates_to") return { type: "relates_to", otherId }
  if (row.type === "blocks") return { type: outgoing ? "blocks" : "blocked_by", otherId }
  return { type: outgoing ? "duplicate_of" : "duplicated_by", otherId }
}

async function toRelations(db: Db, actor: Actor, issueId: string, rows: IssueRelationRow[]): Promise<IssueRelation[]> {
  if (rows.length === 0) return []
  const views = rows.map((row) => ({ row, ...view(row, issueId) }))
  const others = await db
    .select({
      id: issues.id,
      projectId: issues.projectId,
      number: issues.number,
      title: issues.title,
      state: issues.state,
      projectKey: projects.key,
    })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(inArray(issues.id, [...new Set(views.map((v) => v.otherId))]))
  const otherById = new Map(others.map((o) => [o.id, o]))
  const people = await db
    .select()
    .from(users)
    .where(inArray(users.id, [...new Set(rows.map((r) => r.createdByUserId))]))
  const personById = new Map(people.map((p) => [p.id, p]))

  return views.flatMap(({ row, type, otherId }) => {
    const other = otherById.get(otherId)
    const creator = personById.get(row.createdByUserId)
    // A project-scoped agent doesn't see that issues outside its project exist.
    if (!other || !creator || !canSeeProject(actor, other.projectId)) return []
    return [
      {
        id: row.id,
        type,
        issue: {
          id: other.id,
          key: issueKey(other.projectKey, other.number),
          title: other.title,
          state: other.state as IssueState,
        },
        createdBy: actorRef(creator, row.createdByAgentName ? { id: null, name: row.createdByAgentName } : null),
        createdAt: row.createdAt.toISOString(),
      },
    ]
  })
}

/** Every relation of the issue, from its side, oldest first. */
export async function listRelations(db: Db, actor: Actor, ref: string): Promise<IssueRelation[]> {
  const { issue } = await findIssue(db, actor, ref)
  const rows = await db
    .select()
    .from(issueRelations)
    .where(or(eq(issueRelations.fromIssueId, issue.id), eq(issueRelations.toIssueId, issue.id)))
    .orderBy(asc(issueRelations.createdAt), asc(issueRelations.id))
  return toRelations(db, actor, issue.id, rows)
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const code = (error as { code?: unknown }).code ?? (error as { cause?: { code?: unknown } }).cause?.code
  return code === "23505"
}

/**
 * Relates the issue to another. `blocked_by` is stored as the other issue
 * `blocks` this one; `relates_to` is symmetric, so either direction counts as
 * the same relation. Appends `relation.changed` for both issues.
 */
export async function addRelation(
  db: Db,
  actor: Actor,
  ref: string,
  input: ParsedBody<"addRelation">
): Promise<IssueRelation> {
  const { issue, key } = await findIssue(db, actor, ref)
  const { issue: other, key: otherKey } = await findIssue(db, actor, input.issue)
  if (issue.archivedAt) throw new ApiError("conflict", `${key} is archived: restore it before adding relations`)
  if (other.archivedAt) throw new ApiError("conflict", `${otherKey} is archived: restore it before adding relations`)
  if (other.id === issue.id) throw badRequest("an issue can't be related to itself")

  const type: RelationType = input.type === "blocked_by" ? "blocks" : input.type
  const [fromIssueId, toIssueId] = input.type === "blocked_by" ? [other.id, issue.id] : [issue.id, other.id]

  let row: IssueRelationRow
  try {
    row = await db.transaction(async (tx) => {
      const pairs = [and(eq(issueRelations.fromIssueId, fromIssueId), eq(issueRelations.toIssueId, toIssueId))]
      // relates_to either way round, or a blocks cycle of two, is already said.
      if (type === "relates_to" || type === "blocks") {
        pairs.push(and(eq(issueRelations.fromIssueId, toIssueId), eq(issueRelations.toIssueId, fromIssueId)))
      }
      const existing = await tx
        .select()
        .from(issueRelations)
        .where(and(eq(issueRelations.type, type), or(...pairs)))
      if (existing.length) {
        const e = existing[0]!
        const why = e.fromIssueId === fromIssueId || type === "relates_to" ? "already exists" : "would make a cycle (the other issue already blocks this one)"
        throw new ApiError("conflict", `that ${type} relation ${why}`)
      }
      const who = actorColumns(actor)
      const [inserted] = await tx
        .insert(issueRelations)
        .values({ type, fromIssueId, toIssueId, createdByUserId: who.userId, createdByAgentName: who.agentName })
        .returning()
      await relationEvents(tx, actor, inserted!, { added: true })
      return inserted!
    })
  } catch (error) {
    if (isUniqueViolation(error)) throw new ApiError("conflict", `that ${type} relation already exists`)
    throw error
  }
  const [out] = await toRelations(db, actor, issue.id, [row])
  return out!
}

/** Removes a relation of the issue (by the relation's id). */
export async function removeRelation(db: Db, actor: Actor, ref: string, relationId: string) {
  const { issue, key } = await findIssue(db, actor, ref)
  if (issue.archivedAt) throw new ApiError("conflict", `${key} is archived: restore it before removing relations`)
  await db.transaction(async (tx) => {
    const [row] = await tx
      .delete(issueRelations)
      .where(
        and(
          eq(issueRelations.id, relationId),
          or(eq(issueRelations.fromIssueId, issue.id), eq(issueRelations.toIssueId, issue.id))
        )
      )
      .returning()
    if (!row) throw notFound(`relation ${relationId}`)
    // A scoped agent can't remove a relation whose other side it can't see.
    const otherId = row.fromIssueId === issue.id ? row.toIssueId : row.fromIssueId
    const [other] = await tx.select({ projectId: issues.projectId }).from(issues).where(eq(issues.id, otherId))
    if (other && !canSeeProject(actor, other.projectId)) throw notFound(`relation ${relationId}`)
    await relationEvents(tx, actor, row, { added: false })
  })
}

/** One `relation.changed` per side, so each issue's subscribers hear of it. */
async function relationEvents(
  tx: Tx,
  actor: Actor,
  row: IssueRelationRow,
  { added }: { added: boolean }
) {
  const relation: RelationChange = {
    id: row.id,
    type: row.type as RelationType,
    fromIssueId: row.fromIssueId,
    toIssueId: row.toIssueId,
  }
  const sides = await tx
    .select({ id: issues.id, projectId: issues.projectId })
    .from(issues)
    .where(inArray(issues.id, [row.fromIssueId, row.toIssueId]))
  for (const side of sides) {
    await appendEvent(tx, {
      type: "relation.changed",
      actor,
      projectId: side.projectId,
      issueId: side.id,
      data: { changes: { relation: added ? { from: null, to: relation } : { from: relation, to: null } } },
    })
  }
}
