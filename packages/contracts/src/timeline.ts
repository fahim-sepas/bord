import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { BoardMessageId, PageQuery, Timestamp } from "./common.ts"
import { Comment } from "./comments.ts"
import { TaskState } from "./tasks.ts"

/** Issue edits, comments and task events in publication order. */
export const FieldChange = z.object({
  field: z.string(),
  from: z.unknown(),
  to: z.unknown(),
})
export type FieldChange = z.infer<typeof FieldChange>

/**
 * The issue timeline is its thread, in order. Issue edits are posted
 * into the thread as event messages (labelled `bord.event=issue.updated`), so
 * the thread is the one audit trail.
 */
export const TimelineEntry = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("comment"),
    id: BoardMessageId,
    at: Timestamp,
    comment: Comment,
  }),
  z.object({
    kind: z.literal("issue_created"),
    id: BoardMessageId,
    at: Timestamp,
    actor: ActorRef.nullable(),
  }),
  z.object({
    kind: z.literal("issue_updated"),
    id: BoardMessageId,
    at: Timestamp,
    actor: ActorRef.nullable(),
    changes: z.array(FieldChange),
    /** Why the change happened, for derived edits ("a task was claimed"). */
    note: z.string().nullable().optional(),
  }),
  z.object({
    kind: z.literal("task_event"),
    id: BoardMessageId,
    at: Timestamp,
    actor: ActorRef.nullable(),
    taskId: BoardMessageId,
    /** The task's state after the event. */
    state: TaskState,
    text: z.string(),
  }),
])
export type TimelineEntry = z.infer<typeof TimelineEntry>

export const TimelineQuery = PageQuery.extend({
  /** Page direction: `asc` oldest first (default), `desc` newest first. */
  order: z.enum(["asc", "desc"]).optional(),
})
export type TimelineQuery = z.input<typeof TimelineQuery>
