import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { BoardMessageId, PageQuery, Timestamp } from "./common.ts"

/** A comment is a reply in the issue's board thread. */
export const Comment = z.object({
  id: BoardMessageId,
  /** Markdown. */
  body: z.string(),
  /** Null when the author isn't one of ours (board's own code, a sync). */
  author: ActorRef.nullable(),
  /** Board's display for the author: "claude via ronin". Always set. */
  authorDisplay: z.string(),
  createdAt: Timestamp,
  editedAt: Timestamp.nullable(),
})
export type Comment = z.infer<typeof Comment>

export const CommentListQuery = PageQuery
export type CommentListQuery = z.input<typeof CommentListQuery>

export const CreateComment = z.object({
  body: z.string().trim().min(1).max(10_000),
})
export type CreateComment = z.infer<typeof CreateComment>
