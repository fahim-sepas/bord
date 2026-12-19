/**
 * Derived issue state: what an issue's tasks say about it.
 *
 * - A task claimed → the issue moves to `in_progress`, if it's in `backlog`/`todo`.
 * - A task completed, and every task that isn't canceled is completed (≥ 1)
 *   → `in_review`, if it's `in_progress`.
 * - `needsInput` is true while some task is blocked for a person for any
 *   reason but the approval gate (a question), false otherwise.
 *
 * State moves are *edge-triggered* (by the claim or completion that just
 * happened), so a person can still move the issue anywhere afterwards and
 * bord won't fight them until the next task event. `needsInput` is level:
 * recomputed from the tasks every time.
 *
 * The calculation and the writes it causes run in one transaction with the
 * task change, after locking the issue row: concurrent changes for one issue
 * serialize on that lock, and a failed derivation can't leave the state stale.
 */
import { BORD_SYSTEM_ACTOR, type BordEventData, type IssueState, TASK_APPROVAL_KIND } from "@bord/contracts"
import { type Db, issues, tasks, type Tx } from "@bord/db"
import { and, asc, eq, sql } from "drizzle-orm"
import { appendEvent } from "./events.ts"
import { addHistory } from "./history.ts"

export type DerivedTrigger = {
  /** A task of the issue was just claimed. */
  claimed?: boolean
  /** A task of the issue was just completed. */
  completed?: boolean
}

export type DerivedDeps = { db: Db }

export type DerivedChange = {
  eventId: number
  changes: NonNullable<BordEventData["changes"]>
  note: string
}

/** The database clock, so leases and derivation agree across hosts. */
export async function databaseNow(db: Db | Tx): Promise<Date> {
  const rows = await db.execute<{ ms: number }>(
    sql`select (extract(epoch from clock_timestamp()) * 1000)::double precision as ms`
  )
  return new Date(Number(rows[0]!.ms))
}

export { appendEvent as recordEvent } from "./events.ts"

/**
 * Re-derives one issue from its tasks inside the caller's transaction. The
 * caller must already hold the issue row lock (or accept that this call takes
 * it before reading tasks, serializing with other task changes).
 */
export async function applyDerivedStateIn(
  tx: Tx,
  issueId: string,
  trigger: DerivedTrigger = {}
): Promise<DerivedChange | null> {
  const [issue] = await tx.select().from(issues).where(eq(issues.id, issueId)).for("update")
  if (!issue) return null
  const [question] = await tx
    .select({ id: tasks.id, blockedReason: tasks.blockedReason })
    .from(tasks)
    .where(
      and(
        eq(tasks.issueId, issueId),
        eq(tasks.state, "blocked"),
        sql`${tasks.blockedKind} is distinct from ${TASK_APPROVAL_KIND}`
      )
    )
    .orderBy(asc(tasks.createdAt), sql`${tasks.id}::numeric`)
    .limit(1)
  // A completion is the only edge that can initiate automatic review.
  const [remaining] =
    trigger.completed && issue.state === "in_progress"
      ? await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.issueId, issueId), sql`${tasks.state} not in ('completed','canceled')`))
          .limit(1)
      : []
  const needsInput = question !== undefined

  const changes: DerivedChange["changes"] = {}
  const why: string[] = []
  let state: IssueState = issue.state
  if (trigger.claimed && (state === "backlog" || state === "todo")) {
    state = "in_progress"
    why.push("a task was claimed")
  }
  if (trigger.completed && state === "in_progress" && !remaining) {
    state = "in_review"
    why.push("all its tasks are completed")
  }
  if (state !== issue.state) changes.state = { from: issue.state, to: state }
  if (needsInput !== issue.needsInput) {
    changes.needsInput = { from: issue.needsInput, to: needsInput }
    why.push(needsInput ? `a task asks: ${question!.blockedReason ?? ""}` : "no task is waiting on a person")
  }
  if (Object.keys(changes).length === 0) return null

  await tx.update(issues).set({ state, needsInput }).where(eq(issues.id, issueId))
  const note = why.join("; ")
  const messageId = await addHistory(tx, issue.projectId, issueId, {
    kind: "issue_updated",
    actor: BORD_SYSTEM_ACTOR,
    changes: Object.entries(changes).map(([field, change]) => ({ field, ...change })),
    note,
  })
  const eventId = await appendEvent(tx, {
    messageId,
    type: "issue.updated",
    actor: null,
    projectId: issue.projectId,
    issueId,
    data: {
      changes,
      cause: "derived",
      note,
      ...(needsInput && changes.needsInput ? { taskId: question!.id } : {}),
    },
  })
  return { eventId, changes, note }
}

/** Re-derives one issue in its own transaction. Returns what changed, or null. */
export async function applyDerivedState(
  deps: DerivedDeps,
  issueId: string,
  trigger: DerivedTrigger = {}
): Promise<DerivedChange | null> {
  return deps.db.transaction((tx) => applyDerivedStateIn(tx, issueId, trigger))
}
