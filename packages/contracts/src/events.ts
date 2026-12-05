import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { BoardMessageId, Id, queryList, Timestamp } from "./common.ts"
import { TaskState } from "./tasks.ts"

/**
 * Live updates over `GET /api/v1/events` (Server-Sent Events). Each SSE
 * message has `event: <type>`, `id: <cursor>` and `data: <BordEvent JSON>`.
 * Reconnect with `Last-Event-ID` (or `?after=`) to resume. Events say *what*
 * changed; clients refetch the resource. Webhooks deliver the same envelope.
 */
export const BordEventType = z.enum([
  "issue.created",
  "issue.updated",
  "issue.archived",
  "issue.deleted",
  "relation.changed",
  "comment.created",
  "task.changed",
  "inbox.changed",
  "project.changed",
])
export type BordEventType = z.infer<typeof BordEventType>

/**
 * What an event carries beyond its envelope, for consumers (worker, webhooks,
 * web). Every field is optional; which ones are set depends on the type.
 */
export const BordEventData = z.object({
  /**
   * `issue.updated` / `issue.archived` / `project.changed`: the diff, keyed by
   * field name (`state`, `assigneeUserId`, `archivedAt`, ...), values as the
   * Issue/Project shape has them. `relation.changed`: key `relation`, from
   * null (added) or to null (removed), the other side a RelationChange.
   */
  changes: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })).optional(),
  /** `comment.created`: user ids parsed from `@username` in the body. */
  mentions: z.array(Id).optional(),
  /** Set on system-derived changes (state from tasks, needsInput). */
  cause: z.enum(["derived"]).optional(),
  /** `task.changed`: the task's root id and its state after the change. */
  taskId: BoardMessageId.optional(),
  taskState: TaskState.optional(),
})
export type BordEventData = z.infer<typeof BordEventData>

/** `relation.changed`'s `changes.relation` value: the relation, as stored. */
export const RelationChange = z.object({
  id: Id,
  type: z.enum(["blocks", "relates_to", "duplicate_of"]),
  fromIssueId: Id,
  toIssueId: Id,
})
export type RelationChange = z.infer<typeof RelationChange>

export const BordEvent = z.object({
  /** Resume point. Opaque. */
  cursor: z.string(),
  type: BordEventType,
  at: Timestamp,
  actor: ActorRef.nullable(),
  projectId: Id.nullable(),
  issueId: Id.nullable(),
  /** For comment/task events: the board message concerned. */
  messageId: BoardMessageId.nullable(),
  /** For `inbox.changed`: whose inbox. Other users never receive it. */
  userId: Id.nullable(),
  /** Detail for consumers; absent or `{}` when the type carries none. */
  data: BordEventData.optional(),
})
export type BordEvent = z.infer<typeof BordEvent>

export const EventStreamQuery = z.object({
  after: z.string().optional(),
  project: queryList(z.string().min(1)),
  issue: z.string().min(1).optional(),
  type: queryList(BordEventType),
})
export type EventStreamQuery = z.input<typeof EventStreamQuery>
