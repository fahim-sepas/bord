import { z } from "zod"
import { ActorRef } from "./actors.ts"
import {
  BoardMessageId,
  DateOnly,
  Id,
  PageQuery,
  queryBool,
  queryList,
  Timestamp,
} from "./common.ts"
import { ProjectKey } from "./projects.ts"

export const IssueState = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
])
export type IssueState = z.infer<typeof IssueState>

/** States that close an issue. Agents may not move an issue into these. */
export const CLOSED_STATES = ["done", "canceled"] as const satisfies readonly IssueState[]

export const Priority = z.enum(["urgent", "high", "medium", "low", "none"])
export type Priority = z.infer<typeof Priority>

/** Story points. */
export const Estimate = z.union([
  z.literal(1),
  z.literal(2),
  z.literal(3),
  z.literal(5),
  z.literal(8),
])
export type Estimate = z.infer<typeof Estimate>

/** `key=value`, e.g. `type=bug`, `area=auth`. Keys follow board's label-key rules. */
export const Label = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_.-]{0,63}=[^\s=][^\n]{0,255}$/,
    "key=value: key is lowercase letters, digits, _ . -; value is non-empty"
  )
export type Label = z.infer<typeof Label>

/** `API-123` */
export const IssueKey = z.string().regex(/^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/)
export type IssueKey = z.infer<typeof IssueKey>

export function issueKey(projectKey: string, number: number) {
  return `${projectKey}-${number}`
}

/** Path param: an issue's id (UUID) or its key (`API-12`). */
export const IssueRef = z.string().min(1)

/**
 * Progress over an issue's board tasks. `total` excludes canceled tasks;
 * `completed` and `blocked` count those effective states (a lapsed claim
 * counts as ready). `blocked` includes tasks held by the approval gate;
 * `awaitingApproval` counts just those.
 */
export const TaskCounts = z.object({
  total: z.number().int().nonnegative(),
  completed: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  awaitingApproval: z.number().int().nonnegative(),
})
export type TaskCounts = z.infer<typeof TaskCounts>

export const Issue = z.object({
  id: Id,
  projectId: Id,
  projectKey: ProjectKey,
  /** Per-project sequence. */
  number: z.number().int().positive(),
  /** `API-123` */
  key: IssueKey,
  title: z.string(),
  /** Markdown. */
  description: z.string(),
  state: IssueState,
  priority: Priority,
  /** Always a human, never an agent. */
  assigneeUserId: Id.nullable(),
  labels: z.array(Label),
  dueDate: DateOnly.nullable(),
  estimate: Estimate.nullable(),
  /** Derived: some task of the issue is blocked on a question for a person. */
  needsInput: z.boolean(),
  /** Root message of the issue's thread on board. The thread is the issue's timeline. */
  boardThreadId: BoardMessageId.nullable(),
  /**
   * Manual order within the project: the Kanban board sorts each column by it.
   * Opaque and unique per project; compare bytewise (`a < b`), not with `localeCompare`.
   */
  rank: z.string(),
  /**
   * Progress over the issue's tasks, for list rows and cards without a task
   * fetch. Null when board is unavailable; absent on writes that don't read
   * board yet. Canceled tasks don't count toward `total`.
   */
  taskCounts: TaskCounts.nullable().optional(),
  createdBy: ActorRef,
  archivedAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type Issue = z.infer<typeof Issue>

export const IssueSort = z.enum([
  "updated_desc",
  "created_desc",
  "created_asc",
  "priority",
  "due_date",
  /** The board's manual order (`rank`). */
  "manual",
])
export type IssueSort = z.infer<typeof IssueSort>

export const IssueListQuery = PageQuery.extend({
  /** Project ids or keys. */
  project: queryList(z.string().min(1)),
  state: queryList(IssueState),
  /** User ids, `me`, or `none` for unassigned. */
  assignee: queryList(z.string().min(1)),
  /** Every label must match (AND). */
  label: queryList(Label),
  priority: queryList(Priority),
  /** Postgres full-text search over title and description. */
  q: z.string().trim().min(1).max(500).optional(),
  /** false (default): live issues only; true: archived issues only. */
  archived: queryBool,
  needsInput: queryBool,
  sort: IssueSort.optional(),
})
/** What a client sends. */
export type IssueListQuery = z.input<typeof IssueListQuery>
/** What the server reads, after defaults and parsing. */
export type IssueListFilter = z.output<typeof IssueListQuery>

export const CreateIssue = z.object({
  /** Project id or key. */
  project: z.string().min(1),
  title: z.string().trim().min(1).max(300),
  description: z.string().max(100_000).default(""),
  state: IssueState.default("backlog"),
  priority: Priority.default("none"),
  assigneeUserId: Id.nullable().default(null),
  labels: z.array(Label).max(50).default([]),
  dueDate: DateOnly.nullable().default(null),
  estimate: Estimate.nullable().default(null),
})
export type CreateIssue = z.input<typeof CreateIssue>

export const UpdateIssue = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().max(100_000),
    state: IssueState,
    priority: Priority,
    assigneeUserId: Id.nullable(),
    labels: z.array(Label).max(50),
    dueDate: DateOnly.nullable(),
    estimate: Estimate.nullable(),
  })
  .partial()
export type UpdateIssue = z.infer<typeof UpdateIssue>

/**
 * Puts an issue in a column of the board, at a position: right after `after`,
 * else right before `before` (ids or keys of issues in the same project; send
 * both, the server goes by `after`). Neither keeps its place. `state` moves it
 * to that column, with the same rules and thread post as an edit.
 */
export const MoveIssue = z
  .object({
    state: IssueState.optional(),
    after: z.string().min(1).nullable().optional(),
    before: z.string().min(1).nullable().optional(),
  })
  .refine((m) => m.state !== undefined || m.after != null || m.before != null, {
    message: "give a state, or a neighbour to place it after or before",
  })
export type MoveIssue = z.input<typeof MoveIssue>

export const ArchiveIssue = z.object({
  /** false restores an archived issue. */
  archived: z.boolean().default(true),
})
export type ArchiveIssue = z.input<typeof ArchiveIssue>
