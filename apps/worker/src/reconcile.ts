/**
 * Board's timers run in-process (no scheduler): a restart drops them. What
 * that means for us, and what the worker does about it:
 *
 * - Scheduled messages: board re-arms every pending send on an instance's
 *   first call (in-process scheduler → `rearm()`). The api's board re-arms its
 *   own when it serves its first request; the worker's board instance does the
 *   same on the worker's first call (the feed read below), so pending sends go
 *   out even while nobody uses the api. Two instances arming the same send is
 *   safe: board sends each one once.
 * - Lease expiry: board doesn't re-arm lease timers. A lapsed claim is still
 *   claimable (every claim checks the clock), and board writes `task.expired`
 *   with the next claim, but until then the task reads `claimed`. Our Task
 *   view already shows such a task `ready` (services/tasks.ts#effectiveState);
 *   `sweepLapsedLeases` also appends `task.changed` once per lapsed claim so
 *   live views refresh, and re-derives the issue.
 * - Watcher / sync retries: bord registers no watchers or syncs.
 *
 * Board has no API to append `task.expired` for a lapsed claim ourselves.
 */
import { TASK_ISSUE_LABEL } from "@bord/contracts"
import { type Db, eventLog } from "@bord/db"
import type { Board } from "@vercel/board"
import { and, eq, sql } from "drizzle-orm"
import { applyDerivedState, recordEvent } from "../../api/src/services/derived-state.ts"
import { systemBoard } from "../../api/src/services/tasks.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Reports each claim whose lease ran out once. Returns how many it reported. */
export async function sweepLapsedLeases(deps: { db: Db; team: Board }, now = Date.now()): Promise<number> {
  const board = systemBoard(deps.team)
  let reported = 0
  let after: string | undefined
  for (let page = 0; page < 50; page++) {
    const { tasks, cursor } = await board.listTasks({
      channel: "projects/",
      label: [],
      state: "claimed",
      limit: 200,
      ...(after ? { after } : {}),
    })
    for (const { message } of tasks) {
      const claim = message.task?.claim
      const issueId = message.labels[TASK_ISSUE_LABEL]
      if (!claim || Date.parse(claim.until) > now || !issueId || !UUID.test(issueId)) continue
      const [seen] = await deps.db
        .select({ id: eventLog.id })
        .from(eventLog)
        .where(
          and(
            eq(eventLog.type, "task.changed"),
            eq(eventLog.messageId, message.id),
            sql`${eventLog.data}->>'boardEvent' = 'lease.lapsed'`,
            sql`(${eventLog.data}->>'boardVersion')::bigint = ${message.version}`
          )
        )
        .limit(1)
      if (seen) continue
      const [issue] = await deps.db.execute<{ project_id: string }>(
        sql`select project_id from bord.issues where id = ${issueId}`
      )
      if (!issue) continue
      await recordEvent(deps.db, {
        type: "task.changed",
        actor: null,
        projectId: issue.project_id,
        issueId,
        messageId: message.id,
        data: {
          taskId: message.id,
          taskState: "ready",
          boardEvent: "lease.lapsed",
          boardVersion: message.version,
          note: `the claim by ${claim.actor} ran out at ${claim.until}`,
        },
      })
      await applyDerivedState({ db: deps.db, board }, issueId)
      reported++
    }
    if (tasks.length < 200 || cursor === after) break
    after = cursor
  }
  return reported
}
