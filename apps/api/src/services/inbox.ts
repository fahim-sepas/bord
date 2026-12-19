/**
 * The inbox: per-person notifications. Items are written by the worker from
 * the event log (assigned, mentioned, state_changed, needs_input, task
 * outcomes); people read and mark them here.
 */
import { type InboxItem, type InboxKind, issueKey, type ParsedBody, type ParsedQuery } from "@bord/contracts"
import { type Db, inboxItems, issues, projects, users } from "@bord/db"
import { and, desc, eq, inArray, isNotNull, isNull, type SQL } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import { badRequest } from "../http/errors.ts"
import { actorRef } from "./actors.ts"
import { recordEvent } from "./derived-state.ts"

const actorUsers = alias(users, "actor_users")

export async function listInbox(db: Db, actor: Actor, query: ParsedQuery<"listInbox">) {
  const userId = actorUser(actor).id
  const where: SQL[] = [eq(inboxItems.userId, userId)]
  if (actor.kind === "agent" && actor.projectScope) where.push(eq(issues.projectId, actor.projectScope))
  if (query.unread) where.push(isNull(inboxItems.readAt))
  const limit = query.limit ?? 50
  const offset = decodeCursor(query.cursor)
  const rows = await db
    .select({ item: inboxItems, issueNumber: issues.number, issueTitle: issues.title, projectKey: projects.key, actor: actorUsers })
    .from(inboxItems)
    .innerJoin(issues, eq(inboxItems.issueId, issues.id))
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .leftJoin(actorUsers, eq(inboxItems.actorUserId, actorUsers.id))
    .where(and(...where))
    // A worker batch shares one transaction timestamp. Preserve publication order within it.
    .orderBy(desc(inboxItems.createdAt), desc(inboxItems.sourceEventId), desc(inboxItems.id))
    .limit(limit + 1)
    .offset(offset)
  const items: InboxItem[] = rows.slice(0, limit).map((r) => ({
    id: r.item.id,
    userId: r.item.userId,
    kind: r.item.kind as InboxKind,
    issueId: r.item.issueId,
    issueKey: issueKey(r.projectKey, r.issueNumber),
    issueTitle: r.issueTitle,
    actor: r.actor ? actorRef(r.actor, r.item.actorAgentName ? { id: null, name: r.item.actorAgentName } : null) : null,
    summary: r.item.summary,
    createdAt: r.item.createdAt.toISOString(),
    readAt: r.item.readAt?.toISOString() ?? null,
  }))
  return { items, nextCursor: rows.length > limit ? encodeCursor(offset + limit) : null }
}

export async function markInboxRead(db: Db, actor: Actor, body: ParsedBody<"markInboxRead">) {
  const userId = actorUser(actor).id
  const where: SQL[] = [eq(inboxItems.userId, userId)]
  if (actor.kind === "agent" && actor.projectScope) {
    where.push(
      inArray(
        inboxItems.issueId,
        db.select({ id: issues.id }).from(issues).where(eq(issues.projectId, actor.projectScope))
      )
    )
  }
  if (body.ids) {
    if (body.ids.length === 0) return { updated: 0 }
    where.push(inArray(inboxItems.id, body.ids))
  }
  // Only rows whose state actually changes count.
  where.push(body.read ? isNull(inboxItems.readAt) : isNotNull(inboxItems.readAt))
  return db.transaction(async (tx) => {
    const updated = await tx
      .update(inboxItems)
      .set({ readAt: body.read ? new Date() : null })
      .where(and(...where))
      .returning({ id: inboxItems.id })
    if (updated.length) await recordEvent(tx, { type: "inbox.changed", actor, userId })
    return { updated: updated.length }
  })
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
