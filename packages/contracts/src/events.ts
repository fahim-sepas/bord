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
  "agent_key.changed",
  "webhook.changed",
])
export type BordEventType = z.infer<typeof BordEventType>

/**
 * What an event carries beyond its envelope. Every field is optional: each
 * event type sets the ones that concern it.
 */
export const BordEventData = z.object({
  /**
   * `issue.updated`: what changed, keyed by Issue field name (`state`,
   * `assigneeUserId`, `needsInput`, `archivedAt`, …), values as the Issue/Project shape
   * has them. `relation.changed`: key `relation`, from null (added) or to null
   * (removed), the other side a RelationChange.
   */
  changes: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() })).optional(),
  /** `comment.created`: user ids mentioned (`@username`) in the comment. */
  mentions: z.array(Id).optional(),
  /**
   * `derived`: a system change bord made itself (issue state from its tasks,
   * needs-input), not a person's or an agent's edit. `actor` is then null.
   */
  cause: z.enum(["derived"]).optional(),
  /** A sentence saying why, for derived changes: "first task claimed". */
  note: z.string().optional(),
  /** `task.changed`: the task (its root message id on board) and its state after the change. */
  taskId: BoardMessageId.optional(),
  taskState: TaskState.optional(),
  /** `task.changed`: board's own event type for the change (`task.claimed`, `task.expired`, …). */
  boardEvent: z.string().optional(),
  /** `task.changed`: the task message's board version after the change. */
  boardVersion: z.number().int().optional(),
  /** `agent_key.changed` / `webhook.changed`: which one. */
  agentKeyId: Id.optional(),
  webhookId: Id.optional(),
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
