import type { ActorRef, Comment, ParsedBody, ParsedQuery } from "@bord/contracts"
import { type Db, users } from "@bord/db"
import type { MessageView } from "@vercel/board"
import { inArray } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { BoardActorClient } from "../board/gateway.ts"
import type { BoardService } from "../board/index.ts"
import { ApiError, badRequest } from "../http/errors.ts"
import { actorRefOf, resolveBoardActors } from "./actors.ts"
import { appendEvent } from "./events.ts"
import { EVENT_LABEL, findIssue } from "./issues.ts"

/** Board's stored mention form: `@[bord:user:<id>]` or `@[bord:user:<id>+claude]`. */
const STORED_MENTION = /@\[([^\]\s]+)\]/g

/** A reply that is a comment: not one of our event messages, not deleted. */
export function isComment(message: MessageView): boolean {
  return !message.deleted && !(EVENT_LABEL in message.labels)
}

/** Board actor ids mentioned in a message's stored text. */
export function storedMentions(text: string): string[] {
  return [...text.matchAll(STORED_MENTION)].map((m) => m[1]!)
}

/** Board's display of a message's author: "claude via ronin", "alice". */
function authorDisplay(message: MessageView, ref: ActorRef | null): string {
  if (ref) return ref.displayName
  const author = message.author
  if (!author) return message.by.actor
  return author.via ? `${author.name} via ${author.via.name}` : author.name
}

/**
 * Turns `@[bord:user:<id>]` back into `@username` (and `@owner/agent`) for
 * readers; mentions of actors that aren't ours stay as board stored them.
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

/** Every board actor id to resolve for these messages: authors and mentions. */
export function actorIdsOf(messages: MessageView[]): string[] {
  return messages.flatMap((m) => [m.by.actor, ...storedMentions(m.text)])
}

export function toComment(message: MessageView, actors: Map<string, ActorRef | null>): Comment {
  const author = actors.get(message.by.actor) ?? null
  return {
    id: message.id,
    body: renderText(message.text, actors),
    author,
    authorDisplay: authorDisplay(message, author),
    createdAt: message.createdAt,
    editedAt: message.editedAt,
  }
}

/** Every reply in a thread, oldest first, a page of board's at a time. */
export async function* threadReplies(
  gateway: BoardActorClient,
  root: string,
  after: string = root
): AsyncGenerator<MessageView[]> {
  let cursor = after
  for (;;) {
    const page = await gateway.thread(root, { after: cursor, limit: PAGE })
    if (page.replies.length === 0) return
    yield page.replies
    if (page.replies.length < PAGE) return
    cursor = page.replies.at(-1)!.id
  }
}
const PAGE = 200

/**
 * Comments: replies in the issue's thread, oldest first. The cursor is the
 * last comment's board id, opaque to clients.
 */
export async function listComments(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  ref: string,
  query: ParsedQuery<"listComments">
) {
  const { issue } = await findIssue(deps.db, actor, ref)
  const limit = query.limit ?? 50
  const root = issue.boardThreadId
  if (!root) return { items: [], nextCursor: null }

  const picked: MessageView[] = []
  for await (const replies of threadReplies(deps.board.gateway.as(actor), root, decodeCursor(query.cursor) ?? root)) {
    picked.push(...replies.filter(isComment))
    if (picked.length > limit) break
  }
  const page = picked.slice(0, limit)
  const actors = await resolveBoardActors(deps.db, actorIdsOf(page))
  return {
    items: page.map((m) => toComment(m, actors)),
    nextCursor: picked.length > limit ? encodeCursor(page.at(-1)!.id) : null,
  }
}

/**
 * Replies in the issue's thread as the caller. `@username` mentions of our
 * people are resolved here (board only knows handles that have written on it)
 * and go out on `comment.created` as `data.mentions` (user ids).
 */
export async function createComment(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  ref: string,
  input: ParsedBody<"createComment">
): Promise<Comment> {
  const { issue, key } = await findIssue(deps.db, actor, ref)
  if (issue.archivedAt) throw new ApiError("conflict", `${key} is archived: restore it before commenting`)
  if (!issue.boardThreadId) throw badRequest("this issue has no board thread")
  const mentions = await resolveMentions(deps.db, input.body)
  const message = await deps.board.gateway.as(actor).reply(issue.boardThreadId, { text: input.body })
  await appendEvent(deps.db, {
    type: "comment.created",
    actor,
    projectId: issue.projectId,
    issueId: issue.id,
    messageId: message.id,
    data: { mentions },
  })
  const actors = await resolveBoardActors(deps.db, actorIdsOf([message]))
  // Board stores the author as the caller, and resolves to the same ref, but with our key id.
  actors.set(message.by.actor, actorRefOf(actor))
  return toComment(message, actors)
}

/**
 * `@username` → user ids, for our people only. Ignores code (fenced and
 * inline), emails, and agent handles (`@ronin/claude`).
 */
export async function resolveMentions(db: Db, body: string): Promise<string[]> {
  const prose = body.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ")
  const names = [...prose.matchAll(/(?<![\w@./-])@([a-z][a-z0-9_-]{0,31})(?![\w/@-])/gi)].map((m) => m[1]!.toLowerCase())
  if (names.length === 0) return []
  const found = await db.select({ id: users.id, username: users.username }).from(users).where(inArray(users.username, [...new Set(names)]))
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
    if (typeof a === "string" && a.length > 0) return a
  } catch {}
  throw badRequest("invalid cursor")
}
