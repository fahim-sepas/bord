/**
 * Inbox fan-out: turns events into inbox items.
 *
 * - `issue.created` with an assignee, `issue.updated` changing `assigneeUserId`
 *   → `assigned` to the new assignee.
 * - `issue.updated` changing `state` → `state_changed` to the assignee and the creator.
 * - `issue.updated` setting `needsInput` → `needs_input` to the assignee, or the creator;
 *   clearing it marks that issue's open `needs_input` items read (the question was answered).
 * - `comment.created` → `mentioned` to each mentioned user, `commented` to the
 *   assignee and creator (unless mentioned).
 * - `task.changed` to completed/failed → `task_completed`/`task_failed` to
 *   the assignee, or the creator; `note === "awaiting_approval"` → `needs_input`.
 *
 * A person never gets an item for their own action. An agent's action does
 * notify its owner: the agent did it, not them.
 */
import type { BordEventData, InboxKind } from "@bord/contracts"
import { type EventLogRow, inboxItems, issues, type Tx, users } from "@bord/db"
import { and, eq, inArray, isNull } from "drizzle-orm"
import { recordEvent } from "../../api/src/services/derived-state.ts"

type Item = { userId: string; kind: InboxKind; summary: string }

export async function fanOut(tx: Tx, event: EventLogRow): Promise<number> {
  if (!event.issueId) return 0
  const [issue] = await tx.select().from(issues).where(eq(issues.id, event.issueId))
  if (!issue) return 0
  const data = (event.data ?? {}) as BordEventData
  const by = await actorName(tx, event)
  const self = event.actorAgentName ? null : event.actorUserId
  const owner = issue.assigneeUserId ?? issue.createdByUserId
  const items: Item[] = []

  switch (event.type) {
    case "issue.created":
      if (issue.assigneeUserId) items.push({ userId: issue.assigneeUserId, kind: "assigned", summary: `${by} assigned you` })
      break
    case "issue.updated": {
      const changes = data.changes ?? {}
      const derived = data.cause === "derived"
      const assignee = changes.assigneeUserId?.to
      if (typeof assignee === "string") items.push({ userId: assignee, kind: "assigned", summary: `${by} assigned you` })
      if (changes.state) {
        const move = `from ${String(changes.state.from)} to ${String(changes.state.to)}`
        const summary = derived ? `Moved ${move} by its tasks` : `${by} moved it ${move}`
        for (const userId of [issue.assigneeUserId, issue.createdByUserId]) {
          if (userId) items.push({ userId, kind: "state_changed", summary })
        }
      }
      if (changes.needsInput?.to === true) {
        items.push({ userId: owner, kind: "needs_input", summary: data.note ?? "A task needs your input" })
      }
      if (changes.needsInput?.to === false) {
        // The question was answered: its open needs_input items are resolved.
        const resolved = await tx
          .update(inboxItems)
          .set({ readAt: new Date() })
          .where(and(eq(inboxItems.issueId, issue.id), eq(inboxItems.kind, "needs_input"), isNull(inboxItems.readAt)))
          .returning({ userId: inboxItems.userId })
        for (const userId of new Set(resolved.map((r) => r.userId))) {
          await recordEvent(tx, { type: "inbox.changed", actor: null, projectId: issue.projectId, issueId: issue.id, userId })
        }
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
    case "task.changed":
      if (data.taskState === "completed") items.push({ userId: owner, kind: "task_completed", summary: `${by} completed a task` })
      if (data.taskState === "failed") items.push({ userId: owner, kind: "task_failed", summary: `${by} failed a task` })
      if (data.note === "awaiting_approval") {
        items.push({ userId: owner, kind: "needs_input", summary: `${by} created a task awaiting approval` })
      }
      break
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
  await tx.insert(inboxItems).values(
    valid.map((r) => ({
      userId: r.userId,
      kind: r.kind,
      issueId: issue.id,
      actorUserId: event.actorUserId,
      actorAgentName: event.actorAgentName,
      summary: r.summary.slice(0, 500),
    }))
  )
  for (const userId of new Set(valid.map((r) => r.userId))) {
    await recordEvent(tx, { type: "inbox.changed", actor: null, projectId: issue.projectId, issueId: issue.id, userId })
  }
  return valid.length
}

async function actorName(tx: Tx, event: EventLogRow): Promise<string> {
  if (!event.actorUserId) return "bord"
  const [user] = await tx.select().from(users).where(eq(users.id, event.actorUserId))
  if (!user) return "someone"
  return event.actorAgentName ? `${event.actorAgentName} via ${user.username}` : user.displayName
}
