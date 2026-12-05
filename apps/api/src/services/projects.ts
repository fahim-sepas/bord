import { type ParsedBody, type ParsedQuery, type Project, projectChannel } from "@bord/contracts"
import { type Db, type ProjectRow, projects } from "@bord/db"
import { and, asc, eq, isNotNull, isNull, type SQL } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { BoardService } from "../board/index.ts"
import { ApiError, notFound } from "../http/errors.ts"
import { appendEvent } from "./events.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    key: row.key,
    name: row.name,
    description: row.description,
    requireAgentTaskApproval: row.requireAgentTaskApproval,
    boardChannel: row.boardChannel,
    archived: row.archivedAt !== null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

/** A project by id or key, as an agent with a project scope may see it. */
export async function findProject(db: Db, actor: Actor | null, ref: string): Promise<ProjectRow> {
  const where = UUID.test(ref) ? eq(projects.id, ref) : eq(projects.key, ref.toUpperCase())
  const [row] = await db.select().from(projects).where(where)
  if (!row || !canSeeProject(actor, row.id)) throw notFound(`project ${ref}`)
  return row
}

export function canSeeProject(actor: Actor | null, projectId: string): boolean {
  return !(actor?.kind === "agent" && actor.projectScope && actor.projectScope !== projectId)
}

export async function listProjects(
  db: Db,
  actor: Actor,
  query: ParsedQuery<"listProjects">
): Promise<Project[]> {
  const where: SQL[] = [query.archived ? isNotNull(projects.archivedAt) : isNull(projects.archivedAt)]
  if (actor.kind === "agent" && actor.projectScope) where.push(eq(projects.id, actor.projectScope))
  const rows = await db.select().from(projects).where(and(...where)).orderBy(asc(projects.key))
  return rows.map(toProject)
}

/** Creates the project and its board channel (as the caller). */
export async function createProject(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  input: ParsedBody<"createProject">
): Promise<Project> {
  const channel = projectChannel(input.key)
  return deps.db.transaction(async (tx) => {
    const inserted = await tx
      .insert(projects)
      .values({
        key: input.key,
        name: input.name,
        description: input.description,
        requireAgentTaskApproval: input.requireAgentTaskApproval,
        boardChannel: channel,
      })
      .onConflictDoNothing()
      .returning()
    const row = inserted[0]
    if (!row) throw new ApiError("conflict", `project key ${input.key} is taken`)
    await deps.board.gateway.as(actor).createChannel(channel)
    await appendEvent(tx, { type: "project.changed", actor, projectId: row.id })
    return toProject(row)
  })
}

/**
 * Admin edit: rename, describe, toggle the approval gate, archive/restore.
 * The key (and so the channel) is permanent. Appends `project.changed` with
 * the diff (Project field names; `archived` as a boolean).
 */
export async function updateProject(
  db: Db,
  actor: Actor,
  ref: string,
  input: ParsedBody<"updateProject">
): Promise<Project> {
  const found = await findProject(db, actor, ref)
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(projects).where(eq(projects.id, found.id)).for("update")
    if (!current) throw notFound(`project ${ref}`)
    const changes: Record<string, { from: unknown; to: unknown }> = {}
    for (const field of ["name", "description", "requireAgentTaskApproval"] as const) {
      if (input[field] !== undefined && input[field] !== current[field]) {
        changes[field] = { from: current[field], to: input[field] }
      }
    }
    const archived = current.archivedAt !== null
    if (input.archived !== undefined && input.archived !== archived) changes.archived = { from: archived, to: input.archived }
    if (Object.keys(changes).length === 0) return toProject(current)

    const [row] = await tx
      .update(projects)
      .set({
        ...(changes.name ? { name: input.name } : {}),
        ...(changes.description ? { description: input.description } : {}),
        ...(changes.requireAgentTaskApproval ? { requireAgentTaskApproval: input.requireAgentTaskApproval } : {}),
        ...(changes.archived ? { archivedAt: input.archived ? new Date() : null } : {}),
      })
      .where(eq(projects.id, current.id))
      .returning()
    await appendEvent(tx, { type: "project.changed", actor, projectId: current.id, data: { changes } })
    return toProject(row!)
  })
}
