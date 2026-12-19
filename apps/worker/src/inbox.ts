/**
 * Inbox fan-out: turns events into inbox items.
 *
 * - `issue.created` with an assignee, `issue.updated` changing `assigneeUserId`
 *   → `assigned` to the new assignee (read from the event's changes, not the
 *   issue's current row, so delayed processing still reaches the right person).
 * - `issue.updated` changing `state` → `state_changed` to the assignee and the creator.
 * - Each question or approval block creates a task-specific notice. Legacy
 *   issue-wide needsInput events are supported during a rolling drain.
 * - `comment.created` → `mentioned` to each mentioned user, `commented` to the
 *   assignee and creator (unless mentioned).
 * - `task.changed` to completed/failed → `task_completed`/`task_failed` to
 *   the assignee, or the creator; `note === "awaiting_approval"` → `needs_input`
 *   with the task id and `requestKind = "approval"`. Any other task change
 *   resolves that task's open `needs_input` items (it was answered, approved,
 *   canceled or otherwise left blocked).
 *
 * A person never gets an item for their own action. An agent's action does
 * notify its owner: the agent did it, not them.
 *
 * Every item records its source event; the unique index on
 * `(source_event_id, user_id, kind)` makes reprocessing idempotent across
 * retries and concurrent workers.
 *
 * `inbox.changed` events are collected and written after all inbox rows for a
 * batch are touched, so the batch acquires issue/user FK locks before the
 * event-log ordering advisory lock (the same order task updates use).
 */
import type { BordEventData, InboxKind } from "@bord/contracts"
import { type EventLogRow, inboxItems, issues, type Tx, users } from "@bord/db"
import { and, eq, inArray, isNull } from "drizzle-orm"
import { recordEvent } from "../../api/src/services/derived-state.ts"

type RequestKind = "approval" | "question"

type Item = {
  userId: string
  kind: InboxKind
  summary: string
  taskId?: string | null
  requestKind?: RequestKind | null
}

/** A deferred `inbox.changed` event; flushed once the batch's rows are written. */
export type InboxChange = { projectId: string; issueId: string; userId: string }

export async function fanOut(tx: Tx, event: EventLogRow, changes: InboxChange[] = []): Promise<number> {
  if (!event.issueId || event.type === "inbox.changed") return 0
  const [issue] = await tx.select().from(issues).where(eq(issues.id, event.issueId))
  if (!issue) return 0
  const data = (event.data ?? {}) as BordEventData
  const by = await actorName(tx, event)
  const self = event.actorAgentName ? null : event.actorUserId
  const owner = issue.assigneeUserId ?? issue.createdByUserId
  const items: Item[] = []

  switch (event.type) {
    case "issue.created":
    case "issue.updated": {
      const diff = data.changes ?? {}
      const derived = data.cause === "derived"
      const assignee = diff.assigneeUserId?.to
      if (typeof assignee === "string")
        items.push({ userId: assignee, kind: "assigned", summary: `${by} assigned you` })
      if (event.type === "issue.created") break
      if (diff.state) {
        const move = `from ${String(diff.state.from)} to ${String(diff.state.to)}`
        const summary = derived ? `Moved ${move} by its tasks` : `${by} moved it ${move}`
        for (const userId of [issue.assigneeUserId, issue.createdByUserId]) {
          if (userId) items.push({ userId, kind: "state_changed", summary })
        }
      }
      if (diff.needsInput?.to === true && !data.taskId) {
        items.push({
          userId: owner,
          kind: "needs_input",
          summary: data.note ?? "A task needs your input",
          taskId: typeof data.taskId === "string" ? data.taskId : null,
          requestKind: "question",
        })
      }
      if (diff.needsInput?.to === false) {
        // The question was answered: resolve open question items, leaving
        // approval notices and other tasks' pending questions alone.
        await resolveNeedsInput(tx, issue.id, issue.projectId, changes, { requestKind: "question" })
      }
      break
    }
    case "comment.created": {
      const mentioned = new Set(data.mentions ?? [])
      for (const userId of mentioned) items.push({ userId, kind: "mentioned", summary: `${by} mentioned you` })
      for (const userId of [issue.assigneeUserId, issue.createdByUserId]) {
        if (userId && !mentioned.has(userId)) items.push({ userId, kind: "commented", summary: `${by} commented` })
      }
      break
    }
    case "task.changed": {
      const taskId = typeof data.taskId === "string" ? data.taskId : null
      if (data.note === "awaiting_approval") {
        items.push({
          userId: owner,
          kind: "needs_input",
          summary: `${by} created a task awaiting approval`,
          taskId,
          requestKind: "approval",
        })
      } else if (taskId && data.boardEvent === "task.blocked" && data.taskState === "blocked") {
        // Each question needs its own item, even when the issue already needs input.
        items.push({
          userId: owner,
          kind: "needs_input",
          taskId,
          requestKind: "question",
          summary: data.note ?? "A task needs your input",
        })
      } else if (taskId) {
        // A changed task no longer waits on a person: resolve its own item.
        await resolveNeedsInput(tx, issue.id, issue.projectId, changes, { taskId })
      }
      if (data.taskState === "completed")
        items.push({ userId: owner, kind: "task_completed", summary: `${by} completed a task` })
      if (data.taskState === "failed")
        items.push({ userId: owner, kind: "task_failed", summary: `${by} failed a task` })
      break
    }
  }

  // One item per person and kind; never for your own action.
  const seen = new Set<string>()
  const rows = items.filter((i) => {
    const key = `${i.userId}:${i.kind}`
    if (i.userId === self || seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (!rows.length) return 0
  const ids = [...new Set(rows.map((r) => r.userId))]
  const known = new Set(
    (
      await tx
        .select({ id: users.id })
        .from(users)
        .where(and(inArray(users.id, ids), isNull(users.deactivatedAt)))
    ).map((u) => u.id)
  )
  const valid = rows.filter((r) => known.has(r.userId))
  if (!valid.length) return 0
  const inserted = await tx
    .insert(inboxItems)
    .values(
      valid.map((r) => ({
        sourceEventId: event.id,
        userId: r.userId,
        kind: r.kind,
        issueId: issue.id,
        taskId: r.taskId ?? null,
        requestKind: r.requestKind ?? null,
        actorUserId: event.actorUserId,
        actorAgentName: event.actorAgentName,
        summary: r.summary.slice(0, 500),
      }))
    )
    .onConflictDoNothing()
    .returning({ userId: inboxItems.userId })
  for (const userId of new Set(inserted.map((r) => r.userId))) {
    changes.push({ projectId: issue.projectId, issueId: issue.id, userId })
  }
  return inserted.length
}

/** Writes the deferred `inbox.changed` events. Call after all inbox rows in the batch. */
export async function flushInboxChanges(tx: Tx, changes: InboxChange[]): Promise<void> {
  for (const change of changes) {
    await recordEvent(tx, { type: "inbox.changed", actor: null, ...change })
  }
}

/** Marks matching open `needs_input` items read and records their `inbox.changed`. */
async function resolveNeedsInput(
  tx: Tx,
  issueId: string,
  projectId: string,
  changes: InboxChange[],
  filter: { taskId?: string; requestKind?: RequestKind }
): Promise<number> {
  const where = [eq(inboxItems.issueId, issueId), eq(inboxItems.kind, "needs_input"), isNull(inboxItems.readAt)]
  if (filter.taskId !== undefined) where.push(eq(inboxItems.taskId, filter.taskId))
  if (filter.requestKind !== undefined) where.push(eq(inboxItems.requestKind, filter.requestKind))
  const resolved = await tx
    .update(inboxItems)
    .set({ readAt: new Date() })
    .where(and(...where))
    .returning({ userId: inboxItems.userId })
  for (const userId of new Set(resolved.map((r) => r.userId))) {
    changes.push({ projectId, issueId, userId })
  }
  return resolved.length
}

async function actorName(tx: Tx, event: EventLogRow): Promise<string> {
  if (!event.actorUserId) return "bord"
  const [user] = await tx.select().from(users).where(eq(users.id, event.actorUserId))
  if (!user) return "someone"
  return event.actorAgentName ? `${event.actorAgentName} via ${user.username}` : user.displayName
}
