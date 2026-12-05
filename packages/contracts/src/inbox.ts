import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { Id, PageQuery, queryBool, Timestamp } from "./common.ts"
import { IssueKey } from "./issues.ts"

export const InboxKind = z.enum([
  "assigned",
  "mentioned",
  "state_changed",
  "commented",
  "needs_input",
  "task_completed",
  "task_failed",
])
export type InboxKind = z.infer<typeof InboxKind>

export const InboxItem = z.object({
  id: Id,
  userId: Id,
  kind: InboxKind,
  issueId: Id,
  issueKey: IssueKey,
  issueTitle: z.string(),
  /** Who caused it. Null for derived/system changes. */
  actor: ActorRef.nullable(),
  /** One line for the list. */
  summary: z.string(),
  createdAt: Timestamp,
  readAt: Timestamp.nullable(),
})
export type InboxItem = z.infer<typeof InboxItem>

export const InboxListQuery = PageQuery.extend({
  /** true: unread only. */
  unread: queryBool,
})
export type InboxListQuery = z.input<typeof InboxListQuery>

export const MarkInboxRead = z.object({
  /** Items to mark; omit to mark everything read. */
  ids: z.array(Id).max(500).optional(),
  /** false marks them unread again. */
  read: z.boolean().default(true),
})
export type MarkInboxRead = z.input<typeof MarkInboxRead>

export const MarkedInbox = z.object({ updated: z.number().int().nonnegative() })
export type MarkedInbox = z.infer<typeof MarkedInbox>
