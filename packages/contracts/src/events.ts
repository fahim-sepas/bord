import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { BoardMessageId, Id, queryList, Timestamp } from "./common.ts"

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
})
export type BordEvent = z.infer<typeof BordEvent>

export const EventStreamQuery = z.object({
  after: z.string().optional(),
  project: queryList(z.string().min(1)),
  issue: z.string().min(1).optional(),
  type: queryList(BordEventType),
})
export type EventStreamQuery = z.input<typeof EventStreamQuery>
