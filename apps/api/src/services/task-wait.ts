import { boardActorId, type ParsedQuery, type TaskState, type TaskWait } from "@bord/contracts"
import { type Db, activity, issues, messages, tasks } from "@bord/db"
import { and, eq, gt, isNull, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"
import { notFound } from "../http/errors.ts"
import { commentsFromRows } from "./comments.ts"
import { eventHub } from "./events.ts"
import { getTask } from "./tasks.ts"

/** Notifications can be lost. Keep a bounded fallback even when LISTEN is unavailable. */
const POLL_MS = 5_000

export async function waitTask(
  deps: { db: Db },
  actor: Actor,
  ref: string,
  query: ParsedQuery<"waitTask">,
  signal?: AbortSignal
): Promise<TaskWait> {
  const { db } = deps
  const deadline = Date.now() + query.timeout * 1000
  const me = boardActorId(actorUser(actor).id, actor.kind === "agent" ? actor.agentName : null)
  const scope = actor.kind === "agent" ? actor.projectScope : null
  const visible = and(eq(tasks.id, ref), scope ? eq(issues.projectId, scope) : undefined)
  const state = sql<TaskState>`case when ${tasks.state}='claimed' and ${tasks.claimUntil}<=statement_timestamp()
    then 'ready' else ${tasks.state} end`
  const waiter = createWaiter(db, signal)
  try {
    // The state and baseline must come from the same snapshot. A reply or
    // transition during setup will then be visible on the very first recheck.
    const [initial] = await db
      .select({
        issueId: tasks.issueId,
        state,
        position: sql<number>`(select coalesce(max(position),0) from bord.activity)`.mapWith(Number),
      })
      .from(tasks)
      .innerJoin(issues, eq(issues.id, tasks.issueId))
      .where(visible)
    if (!initial) throw notFound(`task ${ref}`)
    const from = query.while ?? initial.state
    const incoming = and(
      eq(activity.issueId, initial.issueId),
      gt(activity.position, initial.position),
      sql`${activity.entry}->>'kind' = 'message'`,
      sql`${activity.entry} #>> '{message,author,kind}' in ('user','agent')`,
      sql`${activity.entry} #>> '{message,author,boardActorId}' <> ${me}`
    )
    let replied = false
    while (initial.state === from && !signal?.aborted) {
      const [check] = await db
        .select({
          state,
          remaining: sql<number | null>`extract(epoch from (${tasks.claimUntil} - statement_timestamp())) * 1000`,
          replied: sql<boolean>`exists(select 1 from ${activity} where ${incoming}
          and (${activity.taskId} is null or ${activity.taskId}=${ref}))`,
        })
        .from(tasks)
        .innerJoin(issues, eq(issues.id, tasks.issueId))
        .where(visible)
      if (!check) throw notFound(`task ${ref}`)
      replied = check.replied
      const left = deadline - Date.now()
      if (check.state !== from || replied || left <= 0) break
      const lease = check.remaining === null ? POLL_MS : Math.max(1, Math.ceil(Number(check.remaining)))
      await waiter.wait(Math.min(left, POLL_MS, lease))
    }

    const task = await getTask(deps, actor, ref)
    const changed = task.state !== from
    if (signal?.aborted) return { task, changed, reason: "timeout", replies: [], comments: [] }
    const replyRows = await db
      .select()
      .from(messages)
      .where(and(eq(messages.taskId, ref), eq(messages.deleted, false)))
      .orderBy(sql`${messages.id}::numeric desc`)
      .limit(10)
    const commentRows = await db
      .select({ message: messages })
      .from(activity)
      .innerJoin(messages, sql`${messages.id}=${activity.entry} #>> '{message,id}'`)
      .where(and(incoming, isNull(activity.taskId), eq(messages.issueId, initial.issueId), eq(messages.deleted, false)))
      .orderBy(sql`${activity.position} desc`)
      .limit(20)
    const comments = await commentsFromRows(
      db,
      commentRows.reverse().map((r) => r.message)
    )
    return {
      task,
      changed,
      reason: changed ? "state" : replied || comments.length ? "reply" : "timeout",
      replies: await commentsFromRows(db, replyRows.reverse()),
      comments,
    }
  } finally {
    waiter.close()
  }
}

function createWaiter(db: Db, signal?: AbortSignal) {
  let pending = false
  let active: (() => void) | null = null
  const notify = () => {
    pending = true
    active?.()
  }
  const unsubscribe = eventHub(db).subscribe(notify)
  signal?.addEventListener("abort", notify, { once: true })
  return {
    async wait(ms: number) {
      if (pending) {
        pending = false
        return
      }
      if (signal?.aborted) return
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.max(0, ms))
        function done() {
          clearTimeout(timer)
          pending = false
          active = null
          resolve()
        }
        active = done
      })
    },
    close() {
      unsubscribe()
      signal?.removeEventListener("abort", notify)
      active = null
    },
  }
}
