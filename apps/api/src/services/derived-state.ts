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
 * These are system writes: our row changes, `issue.updated` is appended with
 * `actor: null` and `data.cause: "derived"`, and a short note is posted into
 * the issue's board thread (labelled `bord.event=issue.updated`) as board's
 * own code. It runs synchronously after each task operation in the api, and
 * in the worker for task changes made on board directly (see apps/worker).
 * Every rule is guarded by the current state, so running it twice for the
 * same task event changes nothing the second time.
 */
import { type BordEventData, type BordEventType, issueKey, TASK_APPROVAL_KIND } from "@bord/contracts"
import { type Db, eventLog, issues, projects, type Tx } from "@bord/db"
import type { MessageView } from "@vercel/board"
import { eq, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { actorColumns } from "./actors.ts"
import { EVENTS_CHANNEL } from "./events.ts"
import { effectiveState, issueTaskMessages, type SystemBoard } from "./tasks.ts"

export type DerivedTrigger = {
  /** A task of the issue was just claimed. */
  claimed?: boolean
  /** A task of the issue was just completed. */
  completed?: boolean
}

export type DerivedDeps = { db: Db; board: SystemBoard }

export type DerivedChange = {
  eventId: number
  changes: NonNullable<BordEventData["changes"]>
  note: string
}

/**
 * Appends to the event log with a payload. (services/events.ts#appendEvent
 * predates `data`; this is the same insert with it.)
 */
export async function recordEvent(
  db: Db | Tx,
  event: {
    type: BordEventType
    actor?: Actor | null
    /** Instead of `actor`, when only the stored columns are known (the worker). */
    actorColumns?: { userId: string; agentName: string | null } | null
    projectId?: string | null
    issueId?: string | null
    messageId?: string | null
    userId?: string | null
    data?: BordEventData
  }
): Promise<number> {
  const who = event.actor ? actorColumns(event.actor) : (event.actorColumns ?? null)
  const [row] = await db
    .insert(eventLog)
    .values({
      type: event.type,
      actorUserId: who?.userId ?? null,
      actorAgentName: who?.agentName ?? null,
      projectId: event.projectId ?? null,
      issueId: event.issueId ?? null,
      messageId: event.messageId ?? null,
      userId: event.userId ?? null,
      data: event.data ?? {},
    })
    .returning({ id: eventLog.id })
  await db.execute(sql`select pg_notify(${EVENTS_CHANNEL}, '')`)
  return row!.id
}

/** Re-derives one issue from its tasks. Returns what changed, or null. */
export async function applyDerivedState(
  deps: DerivedDeps,
  issueId: string,
  trigger: DerivedTrigger = {}
): Promise<DerivedChange | null> {
  const [found] = await deps.db
    .select({ channel: projects.boardChannel, projectKey: projects.key, number: issues.number })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(eq(issues.id, issueId))
  if (!found) return null

  const messages = await issueTaskMessages((q) => deps.board.listTasks(q), { id: issueId, channel: found.channel })
  const now = Date.now()
  const live = messages.map((m) => effectiveState(m, now)).filter((s) => s !== "canceled")
  const allCompleted = live.length > 0 && live.every((s) => s === "completed")
  const question = messages.find((m) => m.task!.state === "blocked" && m.task!.blocked?.kind !== TASK_APPROVAL_KIND)
  const needsInput = question !== undefined

  const result = await deps.db.transaction(async (tx) => {
    const [issue] = await tx.select().from(issues).where(eq(issues.id, issueId)).for("update")
    if (!issue) return null
    const changes: DerivedChange["changes"] = {}
    const why: string[] = []
    let state = issue.state
    if (trigger.claimed && (state === "backlog" || state === "todo")) {
      state = "in_progress"
      why.push("a task was claimed")
    }
    if (trigger.completed && state === "in_progress" && allCompleted) {
      state = "in_review"
      why.push("all its tasks are completed")
    }
    if (state !== issue.state) changes.state = { from: issue.state, to: state }
    if (needsInput !== issue.needsInput) {
      changes.needsInput = { from: issue.needsInput, to: needsInput }
      why.push(needsInput ? `a task asks: ${question!.task!.blocked!.reason}` : "no task is waiting on a person")
    }
    if (Object.keys(changes).length === 0) return null

    await tx.update(issues).set({ state, needsInput }).where(eq(issues.id, issueId))
    const note = why.join("; ")
    const eventId = await recordEvent(tx, {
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
    return { eventId, changes, note, threadId: issue.boardThreadId }
  })
  if (!result) return null

  if (result.threadId) {
    const key = issueKey(found.projectKey, found.number)
    let message: MessageView | null = null
    try {
      message = await deps.board.reply(result.threadId, {
        text: noteText(key, result.changes, result.note),
        labels: { "bord.event": "issue.updated", "bord.cause": "derived" },
        key: `bord-derived-${result.eventId}`,
      })
    } catch (error) {
      console.warn(`[bord] couldn't post the derived change of ${key}:`, error)
    }
    // getTimeline joins a thread event to its diff by board message id.
    if (message) {
      await deps.db
        .update(eventLog)
        .set({ messageId: message.id })
        .where(eq(eventLog.id, result.eventId))
    }
  }
  return { eventId: result.eventId, changes: result.changes, note: result.note }
}

function noteText(key: string, changes: DerivedChange["changes"], note: string) {
  const lines = Object.entries(changes).map(([field, { from, to }]) =>
    field === "needsInput" ? (to ? "needs input" : "no longer needs input") : `${field}: ${String(from)} → ${String(to)}`
  )
  return `${key} ${lines.join(", ")} (bord: ${note})`
}
