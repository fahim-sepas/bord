import { boardActorId, type Comment, type ParsedQuery, TASK_ISSUE_LABEL, type TaskWait } from "@bord/contracts"
import { type Db, issues } from "@bord/db"
import type { MessageView } from "@vercel/board"
import { eq } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import type { BoardService } from "../board/index.ts"
import { resolveBoardActors } from "./actors.ts"
import { actorIdsOf, isComment, toComment } from "./comments.ts"
import { getTask } from "./tasks.ts"

/** Board holds a long-poll up to 300s; we hold each read shorter and loop to the deadline. */
const POLL_S = 30
const REPLIES = 10
const COMMENTS = 20

/**
 * Holds until the task's state isn't `while` any more (default: its state
 * now), someone other than the caller writes in its thread or on its issue,
 * or the timeout. Board's feed for the issue (`bord.issue`: its thread and
 * its tasks' threads) is the wake-up. The feed's cursor is taken before the
 * state is read, so a change in between still wakes it. A claim whose lease
 * runs out writes nothing to the feed, so a claimed task is read again when
 * its lease is due.
 */
export async function waitTask(
  deps: { db: Db; board: BoardService },
  actor: Actor,
  ref: string,
  query: ParsedQuery<"waitTask">,
  signal?: AbortSignal
): Promise<TaskWait> {
  const gateway = deps.board.gateway.as(actor)
  let task = await getTask(deps, actor, ref) // 404s before anything else
  const [issue] = await deps.db
    .select({ root: issues.boardThreadId })
    .from(issues)
    .where(eq(issues.id, task.issueId))
  const filter = { label: [`${TASK_ISSUE_LABEL}=${task.issueId}`] }
  let { cursor } = await gateway.events({ ...filter, last: 1 }, signal)
  task = await getTask(deps, actor, ref)
  const from = query.while ?? task.state
  const me = boardActorId(actorUser(actor).id, actor.kind === "agent" ? actor.agentName : null)
  const deadline = Date.now() + query.timeout * 1000

  // Someone else's words in the task's thread or the issue's: an answer, maybe.
  const fromSomeoneElse = (message: MessageView | null | undefined) =>
    !!message &&
    (message.re === task.id || (issue?.root != null && message.re === issue.root)) &&
    isComment(message) &&
    message.by.actor !== me &&
    !message.by.actor.startsWith("board:")
  const comments: MessageView[] = []
  let replied = false

  while (task.state === from && !replied && !signal?.aborted) {
    const left = Math.ceil((deadline - Date.now()) / 1000)
    if (left <= 0) break
    let poll = Math.min(left, POLL_S)
    if (task.claim) poll = Math.max(1, Math.min(poll, Math.ceil((Date.parse(task.claim.until) - Date.now()) / 1000) + 1))
    let read
    try {
      read = await gateway.events({ ...filter, after: cursor, wait: poll }, signal)
    } catch (error) {
      if (signal?.aborted) break
      throw error
    }
    cursor = read.cursor
    for (const event of read.events) {
      if (event.type !== "message.posted" || !fromSomeoneElse(event.message)) continue
      replied = true
      if (event.message!.re !== task.id) comments.push(event.message!)
    }
    task = await getTask(deps, actor, ref)
  }
  if (signal?.aborted) return { task, changed: task.state !== from, reason: "timeout", replies: [], comments: [] }

  const thread = await gateway.thread(task.id, { limit: REPLIES })
  const replies = thread.replies.filter(isComment)
  const actors = await resolveBoardActors(deps.db, actorIdsOf([...replies, ...comments]))
  const render = (messages: MessageView[]): Comment[] => messages.map((m) => toComment(m, actors))
  const changed = task.state !== from
  return {
    task,
    changed,
    reason: changed ? "state" : replied ? "reply" : "timeout",
    replies: render(replies),
    comments: render(comments.slice(-COMMENTS)),
  }
}
