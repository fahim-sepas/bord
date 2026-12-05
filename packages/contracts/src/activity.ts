import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { BoardMessageId, Id, Timestamp } from "./common.ts"
import { Comment } from "./comments.ts"
import { TaskState } from "./tasks.ts"
import { FieldChange } from "./timeline.ts"

/**
 * The activity feed: what people and agents did across every project, newest
 * first, read from board's event feed. It covers what bord's own event log
 * doesn't: messages posted on board directly (`vb`, the board protocol) and
 * replies inside task threads.
 */

/** The issue an entry concerns. `title` is null when the issue was hard-deleted since. */
export const ActivityIssue = z.object({
  id: Id,
  key: z.string(),
  title: z.string().nullable(),
})
export type ActivityIssue = z.infer<typeof ActivityIssue>

export const ActivityProject = z.object({ id: Id, key: z.string() })
export type ActivityProject = z.infer<typeof ActivityProject>

/** The task a message or task event belongs to: its root message id and first line. */
export const ActivityTask = z.object({ id: BoardMessageId, title: z.string() })
export type ActivityTask = z.infer<typeof ActivityTask>

const base = {
  /** The board event's cursor. Unique, and the entry's order in the feed. */
  id: z.string(),
  at: Timestamp,
  project: ActivityProject.nullable(),
  issue: ActivityIssue.nullable(),
}

export const ActivityEntry = z.discriminatedUnion("kind", [
  z.object({
    ...base,
    kind: z.literal("issue_created"),
    actor: ActorRef.nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("issue_updated"),
    actor: ActorRef.nullable(),
    changes: z.array(FieldChange),
    note: z.string().nullable(),
  }),
  z.object({
    ...base,
    kind: z.literal("message"),
    /**
     * Where it was posted: a comment in the issue's thread, a reply in a
     * task's thread, or anywhere else in the project channel (a thread of its
     * own, or a reply in one).
     */
    thread: z.enum(["issue", "task", "channel"]),
    task: ActivityTask.nullable(),
    message: Comment,
  }),
  z.object({
    ...base,
    kind: z.literal("task_event"),
    actor: ActorRef.nullable(),
    task: ActivityTask,
    /** Board's event type: `task.claimed`, `task.completed`, … */
    event: z.string(),
    /** The task's state after the event; null when the event doesn't say (`task.created`, `task.unblocked`). */
    state: TaskState.nullable(),
    /** The result, failure reason or question the event carries. */
    detail: z.string().nullable(),
  }),
])
export type ActivityEntry = z.infer<typeof ActivityEntry>
export type ActivityKind = ActivityEntry["kind"]

export const ActivityWho = z.enum(["everyone", "agents", "people"])
export type ActivityWho = z.infer<typeof ActivityWho>

export const ActivityQuery = z.object({
  /** A project key or id. Omitted: every project the caller can read. */
  project: z.string().min(1).optional(),
  who: ActivityWho.default("everyone"),
  /**
   * A `cursor` this route answered: only what happened since, newest first.
   * Omitted: the latest entries.
   */
  after: z.string().min(1).optional(),
  /** Latest entries to answer when `after` is omitted. */
  limit: z.coerce.number().int().min(1).max(100).default(50),
})
export type ActivityQuery = z.input<typeof ActivityQuery>

export const ActivityPage = z.object({
  /** Newest first. */
  items: z.array(ActivityEntry),
  /**
   * Board's feed position this read reflects. Pass it back as `after` for
   * what comes next; it isn't a page cursor (the feed can't page back).
   */
  cursor: z.string(),
  /** With `after`: the read stopped before the feed's end. Read again from `cursor`. */
  more: z.boolean(),
})
export type ActivityPage = z.infer<typeof ActivityPage>
