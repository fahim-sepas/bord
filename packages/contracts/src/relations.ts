import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { Id, Timestamp } from "./common.ts"
import { IssueKey, IssueState } from "./issues.ts"

/** What is stored. `blocked_by` is never stored: it is `blocks` read from the other side. */
export const RelationType = z.enum(["blocks", "relates_to", "duplicate_of"])
export type RelationType = z.infer<typeof RelationType>

/** What a reader sees from one issue's side. */
export const RelationView = z.enum([
  "blocks",
  "blocked_by",
  "relates_to",
  "duplicate_of",
  "duplicated_by",
])
export type RelationView = z.infer<typeof RelationView>

export const IssueRelation = z.object({
  id: Id,
  /** From the issue being read. */
  type: RelationView,
  issue: z.object({
    id: Id,
    key: IssueKey,
    title: z.string(),
    state: IssueState,
  }),
  createdBy: ActorRef,
  createdAt: Timestamp,
})
export type IssueRelation = z.infer<typeof IssueRelation>

export const AddRelation = z.object({
  /** `blocked_by` is accepted and stored as the other issue `blocks` this one. */
  type: z.enum(["blocks", "blocked_by", "relates_to", "duplicate_of"]),
  /** The other issue: id or key. */
  issue: z.string().min(1),
})
export type AddRelation = z.infer<typeof AddRelation>
