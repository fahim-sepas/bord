/**
 * Agent keys: a person's credential for one of their agents ("claude via
 * ronin"). The plaintext is returned once; only its SHA-256 is kept.
 */
import type { AgentKey, CreatedAgentKey, ParsedBody, ParsedQuery } from "@bord/contracts"
import { type AgentKeyRow, agentKeys, type Db, projects, users } from "@bord/db"
import { and, asc, eq, isNotNull, isNull, type SQL, sql } from "drizzle-orm"
import { generateAgentKey } from "../auth/agent-keys.ts"
import type { Actor } from "../auth/types.ts"
import { actorUser, isAdmin } from "../auth/types.ts"
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts"
import { recordEvent } from "./derived-state.ts"

export function toAgentKey(row: AgentKeyRow): AgentKey {
  return {
    id: row.id,
    name: row.name,
    ownerUserId: row.ownerUserId,
    projectId: row.projectId,
    prefix: row.prefix,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
  }
}

export async function listAgentKeys(db: Db, actor: Actor, query: ParsedQuery<"listAgentKeys">) {
  if (query.all && !isAdmin(actor)) throw forbidden("only admins list everyone's keys")
  const where: SQL[] = []
  if (!query.all) where.push(eq(agentKeys.ownerUserId, actorUser(actor).id))
  if (query.revoked === true) where.push(isNotNull(agentKeys.revokedAt))
  if (query.revoked === false) where.push(isNull(agentKeys.revokedAt))
  const rows = await db
    .select()
    .from(agentKeys)
    .where(and(...where))
    .orderBy(asc(agentKeys.createdAt), asc(agentKeys.id))
  return { items: rows.map(toAgentKey), nextCursor: null }
}

export async function createAgentKey(db: Db, actor: Actor, body: ParsedBody<"createAgentKey">): Promise<CreatedAgentKey> {
  const me = actorUser(actor)
  const ownerUserId = body.ownerUserId ?? me.id
  if (ownerUserId !== me.id && !isAdmin(actor)) {
    throw forbidden("only admins create keys for someone else")
  }

  const { key, prefix, hashedKey } = generateAgentKey()
  return db.transaction(async (tx) => {
    // Lock the owner row so concurrent creates for the same owner serialize their name check.
    const [owner] = await tx
      .select({ id: users.id, deactivatedAt: users.deactivatedAt })
      .from(users)
      .where(eq(users.id, ownerUserId))
      .for("update")
    if (!owner) throw badRequest(`owner ${ownerUserId} is not a user`)
    if (owner.deactivatedAt) throw badRequest(`owner ${ownerUserId} is deactivated`)

    if (body.projectId) {
      const [project] = await tx
        .select({ id: projects.id, key: projects.key, archivedAt: projects.archivedAt })
        .from(projects)
        .where(eq(projects.id, body.projectId))
      if (!project) throw badRequest(`project ${body.projectId} doesn't exist`)
      if (project.archivedAt) throw new ApiError("conflict", `project ${project.key} is archived`)
    }

    // Board compares profile names case-insensitively: two live keys of one
    // owner with the same name would be the same agent on board.
    const [clash] = await tx
      .select({ id: agentKeys.id })
      .from(agentKeys)
      .where(
        and(
          eq(agentKeys.ownerUserId, ownerUserId),
          sql`lower(${agentKeys.name}) = ${body.name.toLowerCase()}`,
          isNull(agentKeys.revokedAt)
        )
      )
    if (clash) throw new ApiError("conflict", `a live key named ${body.name} exists for this owner: revoke it first`)

    const [row] = await tx
      .insert(agentKeys)
      .values({ name: body.name, ownerUserId, projectId: body.projectId, prefix, hashedKey })
      .returning()
    await recordEvent(tx, {
      type: "agent_key.changed",
      actor,
      projectId: row!.projectId,
      userId: row!.ownerUserId,
      data: { agentKeyId: row!.id },
    })
    return { ...toAgentKey(row!), key }
  })
}

export async function revokeAgentKey(db: Db, actor: Actor, id: string): Promise<AgentKey> {
  const [row] = await db.select().from(agentKeys).where(eq(agentKeys.id, id))
  if (!row) throw notFound(`agent key ${id}`)
  if (row.ownerUserId !== actorUser(actor).id) {
    if (!isAdmin(actor)) throw notFound(`agent key ${id}`)
  }
  if (row.revokedAt) return toAgentKey(row)
  return db.transaction(async (tx) => {
    const [revoked] = await tx
      .update(agentKeys)
      .set({ revokedAt: new Date() })
      .where(eq(agentKeys.id, id))
      .returning()
    await recordEvent(tx, {
      type: "agent_key.changed",
      actor,
      projectId: row.projectId,
      userId: row.ownerUserId,
      data: { agentKeyId: id },
    })
    return toAgentKey(revoked!)
  })
}
