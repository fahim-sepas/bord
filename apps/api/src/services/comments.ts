import { type ActorRef, type Comment, type ParsedBody, type ParsedQuery, parseBoardActorId } from "@bord/contracts"
import { type Db, type MessageRow, type Tx, issues, messages, users } from "@bord/db"
import { and, eq, inArray, isNull, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorRef, actorRefOf } from "./actors.ts"
import { appendEvent } from "./events.ts"
import { reserveCreate } from "./create-requests.ts"
import { addHistory } from "./history.ts"
import { ApiError, badRequest, notFound } from "../http/errors.ts"
import { findIssue } from "./issues.ts"

/** Stored mention form left by historical imports: `@[bord:user:<id>]` or `@[bord:user:<id>+claude]`. */
const STORED_MENTION = /@\[([^\]\s]+)\]/g

/** Actor ids mentioned in a message's stored text, in old stored-mention form. */
export function storedMentions(text: string): string[] {
  return [...text.matchAll(STORED_MENTION)].map((m) => m[1]!)
}

/**
 * Turns `@[bord:user:<id>]` back into `@username` (and `@owner/agent`) for
 * readers; mentions of actors that aren't ours stay as stored.
 */
export function renderText(text: string, actors: Map<string, ActorRef | null>): string {
  return text.replace(STORED_MENTION, (whole, id: string) => {
    const ref = actors.get(id)
    if (!ref) return whole
    if (ref.kind === "user") return `@${ref.username}`
    if (ref.kind === "agent") return `@${ref.ownerUsername}/${ref.agentName}`
    return `@${ref.name}`
  })
}

/** Resolves legacy stored mention ids for a batch of messages (only when one contains them). */
async function actorsForMessages(db: Db | Tx, rows: MessageRow[]): Promise<Map<string, ActorRef | null>> {
  const actors = new Map<string, ActorRef | null>()
  for (const row of rows) {
    if (row.author && row.author.kind !== "system") actors.set(row.author.boardActorId, row.author)
  }
  const ids = [...new Set(rows.flatMap((row) => storedMentions(row.body)))]
  if (ids.length === 0) return actors
  const parsed = new Map(ids.map((id) => [id, parseBoardActorId(id)] as const))
  const userIds = [
    ...new Set(
      [...parsed.values()].flatMap((p) =>
        p && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(p.userId) ? [p.userId] : []
      )
    ),
  ]
  const found = userIds.length ? await db.select().from(users).where(inArray(users.id, userIds)) : []
  const byId = new Map(found.map((u) => [u.id, u]))
  for (const [id, p] of parsed) {
    const user = p && byId.get(p.userId)
    if (user) actors.set(id, actorRef(user, p.agentName ? { id: null, name: p.agentName } : null))
    else if (!actors.has(id)) actors.set(id, null)
  }
  return actors
}

/** One stored message as the public Comment shape. */
export function toComment(message: MessageRow, actors: Map<string, ActorRef | null> = new Map()): Comment {
  return {
    id: message.id,
    body: renderText(message.body, actors),
    author: message.author ?? null,
    authorDisplay: message.authorDisplay,
    createdAt: message.createdAt.toISOString(),
    editedAt: message.editedAt ? message.editedAt.toISOString() : null,
  }
}

/** Converts stored messages to comments, resolving legacy stored mentions in one query if needed. */
export async function commentsFromRows(db: Db | Tx, rows: MessageRow[]): Promise<Comment[]> {
  if (rows.length === 0) return []
  const actors = await actorsForMessages(db, rows)
  return rows.map((row) => toComment(row, actors))
}

/** First line of text, trimmed and capped, as activity/task titles use it. */
export function firstLine(text: string): string {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

/**
 * Writes a message and its immutable history snapshot in the caller's
 * transaction. The caller records any event-log/derived-state side effects.
 */
export async function insertMessage(
  tx: Tx,
  actor: Actor,
  projectId: string,
  issueId: string,
  body: string,
  task?: { id: string; title: string },
  id?: string
): Promise<Comment> {
  const author = actorRefOf(actor)
  let parentId = task?.id ?? null
  if (!parentId) {
    const [issue] = await tx.select({ root: issues.boardThreadId }).from(issues).where(eq(issues.id, issueId))
    parentId = issue?.root ?? null
  }
  const [row] = await tx
    .insert(messages)
    .values({
      id,
      projectId,
      issueId,
      taskId: task?.id ?? null,
      parentId,
      body,
      author,
      authorDisplay: author.displayName,
    })
    .returning()
  const message = row!
  const comment = toComment(message)
  const title = task ? firstLine(task.title) : null
  await addHistory(tx, projectId, issueId, {
    id: message.id,
    at: comment.createdAt,
    kind: "message",
    thread: task ? "task" : "issue",
    task: task ? { id: task.id, title: title! } : null,
    message: comment,
  })
  return comment
}

/**
 * Comments on an issue, oldest first. The cursor is the last comment's message
 * id, opaque to clients; paging is a keyset read by message position.
 */
export async function listComments(deps: { db: Db }, actor: Actor, ref: string, query: ParsedQuery<"listComments">) {
  const { issue } = await findIssue(deps.db, actor, ref)
  const limit = query.limit ?? 50
  const cursor = decodeCursor(query.cursor)
  const where = [eq(messages.issueId, issue.id), isNull(messages.taskId), eq(messages.deleted, false)]
  if (cursor) where.push(sql`${messages.id}::numeric > ${cursor}::numeric`)
  const rows = await deps.db
    .select()
    .from(messages)
    .where(and(...where))
    .orderBy(sql`${messages.id}::numeric`)
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  return {
    items: await commentsFromRows(deps.db, page),
    nextCursor: rows.length > limit ? encodeCursor(page.at(-1)!.id) : null,
  }
}

/**
 * A comment in the issue's thread as the caller. `@username` mentions of our
 * people go out on `comment.created` as `data.mentions` (user ids).
 */
export async function createComment(
  deps: { db: Db },
  actor: Actor,
  ref: string,
  input: ParsedBody<"createComment">,
  requestKey?: string
): Promise<Comment> {
  const { issue, key } = await findIssue(deps.db, actor, ref)
  if (issue.archivedAt) throw new ApiError("conflict", `${key} is archived: restore it before commenting`)
  const mentions = await resolveMentions(deps.db, input.body)
  return deps.db.transaction(async (tx) => {
    const [locked] = await tx
      .select({ archivedAt: issues.archivedAt })
      .from(issues)
      .where(eq(issues.id, issue.id))
      .for("update")
    if (!locked) throw notFound(`issue ${ref}`)
    if (locked.archivedAt) throw new ApiError("conflict", `${key} is archived`)
    const reservation = await reserveCreate(tx, actor, "comment", issue.id, input, requestKey)
    if (reservation?.replay) {
      const [row] = await tx
        .select()
        .from(messages)
        .where(and(eq(messages.id, reservation.id), eq(messages.issueId, issue.id), eq(messages.deleted, false)))
      if (!row) throw notFound("comment")
      return toComment(row)
    }
    const comment = await insertMessage(tx, actor, issue.projectId, issue.id, input.body, undefined, reservation?.id)
    await appendEvent(tx, {
      type: "comment.created",
      actor,
      projectId: issue.projectId,
      issueId: issue.id,
      messageId: comment.id,
      data: { mentions },
    })
    return comment
  })
}

/**
 * `@username` → user ids, for our people only. Ignores code (fenced and
 * inline), emails, and agent handles (`@ronin/claude`).
 */
export async function resolveMentions(db: Db | Tx, body: string): Promise<string[]> {
  const prose = body.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ")
  const names = [...prose.matchAll(/(?<![\w@./-])@([a-z][a-z0-9_-]{0,31})(?![\w/@-])/gi)].map((m) =>
    m[1]!.toLowerCase()
  )
  if (names.length === 0) return []
  const found = await db
    .select({ id: users.id, username: users.username })
    .from(users)
    .where(inArray(users.username, [...new Set(names)]))
  const byName = new Map(found.map((u) => [u.username, u.id]))
  return [...new Set(names.flatMap((n) => (byName.has(n) ? [byName.get(n)!] : [])))]
}

function encodeCursor(id: string) {
  return Buffer.from(JSON.stringify({ a: id })).toString("base64url")
}

function decodeCursor(cursor: string | undefined): string | undefined {
  if (!cursor) return undefined
  try {
    const { a } = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { a: unknown }
    if (typeof a === "string" && /^[0-9]{1,30}$/.test(a)) return a
  } catch {}
  throw badRequest("invalid cursor")
}
