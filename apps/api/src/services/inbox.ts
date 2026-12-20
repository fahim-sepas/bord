/**
 * The inbox: per-person notifications. Items are written by the worker from
 * the event log (assigned, mentioned, state_changed, needs_input, task
 * outcomes); people read and mark them here.
 */
import { type InboxItem, type InboxKind, issueKey, type ParsedBody, type ParsedQuery } from "@bord/contracts"
import { type Db, inboxItems, issues, projects, users } from "@bord/db"
import { and, desc, eq, inArray, isNotNull, isNull, sql, type SQL } from "drizzle-orm"
import { alias } from "drizzle-orm/pg-core"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import { badRequest } from "../http/errors.ts"
import { actorRef } from "./actors.ts"
import { recordEvent } from "./derived-state.ts"
import { decodeCursorRecord, isTimestampText } from "./page-cursor.ts"

const actorUsers = alias(users, "actor_users")

export async function listInbox(db: Db, actor: Actor, query: ParsedQuery<"listInbox">) {
  const userId = actorUser(actor).id
  const projectScope = actor.kind === "agent" && actor.projectScope ? actor.projectScope : null
  const unread = query.unread === true
  const where: SQL[] = [eq(inboxItems.userId, userId)]
  if (projectScope) where.push(eq(issues.projectId, projectScope))
  if (unread) where.push(isNull(inboxItems.readAt))
  const limit = query.limit ?? 50
  const cursor = decodeInboxCursor(query.cursor, { userId, unread, projectId: projectScope })
  if (cursor) where.push(inboxAfterCursor(cursor))
  const rows = await db
    .select({
      item: inboxItems,
      issueNumber: issues.number,
      issueTitle: issues.title,
      projectKey: projects.key,
      actor: actorUsers,
      createdAtText: sql<string>`${inboxItems.createdAt}::text`,
    })
    .from(inboxItems)
    .innerJoin(issues, eq(inboxItems.issueId, issues.id))
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .leftJoin(actorUsers, eq(inboxItems.actorUserId, actorUsers.id))
    .where(and(...where))
    // A worker batch shares one transaction timestamp. Preserve publication order within it.
    .orderBy(desc(inboxItems.createdAt), desc(inboxItems.sourceEventId), desc(inboxItems.id))
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const items: InboxItem[] = page.map((r) => ({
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
  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? encodeInboxCursor({
            userId,
            unread,
            projectId: projectScope,
            createdAt: last.createdAtText,
            sourceEventId: last.item.sourceEventId,
            id: last.item.id,
          })
        : null,
  }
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

type InboxCursor = {
  userId: string
  unread: boolean
  projectId: string | null
  createdAt: string
  sourceEventId: number | null
  id: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const INBOX_CURSOR_KEYS = ["v", "k", "userId", "unread", "projectId", "createdAt", "sourceEventId", "id"]

function encodeInboxCursor(cursor: InboxCursor) {
  return Buffer.from(JSON.stringify({ v: 2, k: "inbox", ...cursor })).toString("base64url")
}

function decodeInboxCursor(
  cursor: string | undefined,
  expected: Pick<InboxCursor, "userId" | "unread" | "projectId">
): InboxCursor | undefined {
  if (!cursor) return undefined
  const record = decodeCursorRecord(cursor)
  if (
    Object.keys(record).length !== INBOX_CURSOR_KEYS.length ||
    !INBOX_CURSOR_KEYS.every((key) => Object.hasOwn(record, key)) ||
    record.v !== 2 ||
    record.k !== "inbox" ||
    record.userId !== expected.userId ||
    record.unread !== expected.unread ||
    record.projectId !== expected.projectId ||
    !isTimestampText(record.createdAt) ||
    (record.sourceEventId !== null &&
      (typeof record.sourceEventId !== "number" ||
        !Number.isSafeInteger(record.sourceEventId) ||
        record.sourceEventId < 0)) ||
    typeof record.id !== "string" ||
    !UUID.test(record.id)
  ) {
    throw badRequest("invalid cursor")
  }
  return {
    userId: expected.userId,
    unread: expected.unread,
    projectId: expected.projectId,
    createdAt: record.createdAt,
    sourceEventId: record.sourceEventId as number | null,
    id: record.id.toLowerCase(),
  }
}

/**
 * Seek after an inbox cursor in `created_at DESC, source_event_id DESC NULLS FIRST, id DESC`
 * order. A null source event sorts before every non-null one within the same timestamp.
 */
function inboxAfterCursor(cursor: InboxCursor) {
  const earlier = sql`${inboxItems.createdAt} < ${cursor.createdAt}::timestamptz`
  const same = sql`${inboxItems.createdAt} = ${cursor.createdAt}::timestamptz`
  if (cursor.sourceEventId === null) {
    return sql`(${earlier} OR (${same} AND ((${inboxItems.sourceEventId} IS NULL AND ${inboxItems.id} < ${cursor.id}::uuid) OR ${inboxItems.sourceEventId} IS NOT NULL)))`
  }
  return sql`(${earlier} OR (${same} AND (${inboxItems.sourceEventId} < ${cursor.sourceEventId} OR (${inboxItems.sourceEventId} = ${cursor.sourceEventId} AND ${inboxItems.id} < ${cursor.id}::uuid))))`
}
