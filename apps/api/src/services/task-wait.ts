import type { ParsedQuery, TaskWait } from "@bord/contracts"
import type { Actor } from "../auth/types.ts"
import type { BoardService } from "../board/index.ts"
import type { Db } from "@bord/db"
import { resolveBoardActors } from "./actors.ts"
import { actorIdsOf, isComment, toComment } from "./comments.ts"
import { getTask } from "./tasks.ts"

/** Board holds a long-poll up to 300s; we hold each read shorter and loop to the deadline. */
const POLL_S = 30
const REPLIES = 10

/**
 * Holds until the task's state isn't `while` any more (default: its state
 * now), or the timeout. Board's feed for the task's thread (`re`: the task
 * and its replies) is the wake-up: every task event and reply lands there.
 * The feed's cursor is taken before the state is read, so a change in
 * between still wakes the wait.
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
  let { cursor } = await gateway.events({ re: task.id, last: 1 })
  task = await getTask(deps, actor, ref)
  const from = query.while ?? task.state
  const deadline = Date.now() + query.timeout * 1000

  while (task.state === from && !signal?.aborted) {
    const left = Math.ceil((deadline - Date.now()) / 1000)
    if (left <= 0) break
    const read = await gateway.events({ re: task.id, after: cursor, wait: Math.min(left, POLL_S) })
    cursor = read.cursor
    if (read.events.length > 0) task = await getTask(deps, actor, ref)
  }

  const thread = await gateway.thread(task.id, { limit: REPLIES })
  const replies = thread.replies.filter(isComment)
  const actors = await resolveBoardActors(deps.db, actorIdsOf(replies))
  return {
    task,
    changed: task.state !== from,
    replies: replies.map((reply) => toComment(reply, actors)),
  }
}
