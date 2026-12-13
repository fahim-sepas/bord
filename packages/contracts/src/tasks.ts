import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { Comment } from "./comments.ts"
import { BoardMessageId, Id, PageQuery, queryList, Timestamp } from "./common.ts"
import { IssueKey, Label } from "./issues.ts"
import { ProjectKey, ProjectRef } from "./projects.ts"

/**
 * Tasks live in board, not in our tables: a task is a board thread in the
 * project's channel, labelled `bord.issue=<issue id>`. These routes proxy
 * board's task operations and act as the caller (person, or agent via person).
 */
export const TaskState = z.enum([
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
])
export type TaskState = z.infer<typeof TaskState>

/** Label put on every task's root to tie it to its issue. */
export const TASK_ISSUE_LABEL = "bord.issue"

export const Task = z.object({
  /** The task's root message id on board. */
  id: BoardMessageId,
  issueId: Id,
  /** Markdown: instructions for whoever claims it. */
  text: z.string(),
  state: TaskState,
  labels: z.array(Label),
  /** Who made it. Null if board's author isn't one of ours. */
  createdBy: ActorRef.nullable(),
  /** Who last acted on it (claimer, blocker, finisher, or creator). */
  lastActor: ActorRef.nullable().optional(),
  /** The one actor that may claim it (board actor id), or null for anyone. */
  assignedTo: z.string().nullable(),
  /** Task ids it waits for. */
  needs: z.array(BoardMessageId),
  claim: z
    .object({
      /** Board actor id of the holder; `claimedBy` resolves it. */
      actor: z.string(),
      claimedBy: ActorRef.nullable(),
      until: Timestamp,
    })
    .nullable(),
  /** Set while blocked: the question for a person. */
  blocked: z
    .object({ kind: z.string().nullable(), reason: z.string() })
    .nullable(),
  /** The completion note (proof: commit, test output, links). */
  result: z.string().nullable(),
  /** Why it failed or was canceled. */
  reason: z.string().nullable(),
  /** Held by the project's approval gate until a person approves it. */
  awaitingApproval: z.boolean(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
})
export type Task = z.infer<typeof Task>

export const TaskListQuery = PageQuery.extend({
  /** Default: every state. */
  state: queryList(TaskState),
})
export type TaskListQuery = z.input<typeof TaskListQuery>

export const CreateTask = z.object({
  text: z.string().trim().min(1).max(10_000),
  labels: z.array(Label).max(20).default([]),
  /** Task ids (of this issue) it waits for. */
  needs: z.array(BoardMessageId).max(20).default([]),
  /** Board actor id of the one actor that may claim it. */
  assignedTo: z.string().nullable().default(null),
  /** Claim it in the same write (returns the claim). */
  claim: z.boolean().default(false),
  /** Lease in seconds when `claim` is set. */
  lease: z.number().int().min(30).max(3600).optional(),
})
export type CreateTask = z.input<typeof CreateTask>

/** Proof that the caller holds the claim, returned by claim/create. */
export const ClaimProof = z.object({
  epoch: z.number().int().nonnegative(),
  token: z.string().min(1),
})
export type ClaimProof = z.infer<typeof ClaimProof>

export const ClaimTask = z.object({
  lease: z.number().int().min(30).max(3600).optional(),
})
export type ClaimTask = z.input<typeof ClaimTask>

export const ClaimedTask = z.object({
  task: Task,
  epoch: z.number().int().nonnegative(),
  /** Secret: shown only in this answer. Send it back on renew/release/complete/fail/block. */
  token: z.string(),
  until: Timestamp,
})
export type ClaimedTask = z.infer<typeof ClaimedTask>

export const CreatedTask = z.object({
  task: Task,
  claim: ClaimedTask.omit({ task: true }).nullable(),
})
export type CreatedTask = z.infer<typeof CreatedTask>

export const RenewTask = ClaimProof.extend({
  lease: z.number().int().min(30).max(3600).optional(),
})
export type RenewTask = z.infer<typeof RenewTask>

export const RenewedTask = z.object({ task: Task, until: Timestamp })
export type RenewedTask = z.infer<typeof RenewedTask>

export const ReleaseTask = ClaimProof
export type ReleaseTask = z.infer<typeof ReleaseTask>

/** A result note is required: commit, test output, links. */
export const CompleteTask = ClaimProof.extend({
  result: z.string().trim().min(1).max(1000),
})
export type CompleteTask = z.infer<typeof CompleteTask>

export const FailTask = ClaimProof.extend({
  reason: z.string().trim().min(1).max(1000),
})
export type FailTask = z.infer<typeof FailTask>

/**
 * Block with a question for a person: the issue gets "needs input" and its
 * assignee an inbox item. The claim proof is required for a claimed task.
 */
export const BlockTask = ClaimProof.partial().extend({
  question: z.string().trim().min(1).max(1000),
})
export type BlockTask = z.infer<typeof BlockTask>

export const UnblockTask = z.object({
  /** Posted as a reply in the task's thread before unblocking. */
  answer: z.string().trim().min(1).max(10_000).optional(),
})
export type UnblockTask = z.infer<typeof UnblockTask>

export const CancelTask = z.object({
  reason: z.string().trim().min(1).max(1000),
})
export type CancelTask = z.infer<typeof CancelTask>

/** People only: releases a task held by the approval gate. */
export const ApproveTask = z.object({})
export type ApproveTask = z.infer<typeof ApproveTask>

/**
 * Waits for a task to change: answers as soon as its state is no longer
 * `while` (default: its state when the wait starts), or someone else replies
 * in its thread or comments on its issue, or after `timeout` seconds. For an
 * agent that blocked a task with a question: wait for the answer instead of
 * polling.
 */
export const WaitTaskQuery = z.object({
  while: TaskState.optional(),
  /** Seconds, 1 to 120. Wait again for longer. */
  timeout: z.coerce.number().int().min(1).max(120).default(60),
})
export type WaitTaskQuery = z.input<typeof WaitTaskQuery>

export const TaskWait = z.object({
  task: Task,
  /** Whether the task's state is no longer the one waited out. */
  changed: z.boolean(),
  /** Why it answered: the state changed, someone replied or commented, or the timeout came first. */
  reason: z.enum(["state", "reply", "timeout"]),
  /** The newest replies in the task's thread (up to 10, oldest first): a person's answer lands here. */
  replies: z.array(Comment),
  /** Comments on the task's issue by anyone else since the wait began (oldest first, up to 20). */
  comments: z.array(Comment),
})
export type TaskWait = z.infer<typeof TaskWait>

/** `GET /api/v1/approvals`: tasks held by the approval gate, across projects. */
export const ApprovalListQuery = PageQuery.extend({
  /** Only this project (id or key). Default: every live project. */
  project: ProjectRef.optional(),
})
export type ApprovalListQuery = z.input<typeof ApprovalListQuery>

/** A task held by the approval gate, with enough of its issue to show it in a list. */
export const PendingApproval = z.object({
  task: Task,
  issue: z.object({
    id: Id,
    key: IssueKey,
    title: z.string(),
    projectId: Id,
    projectKey: ProjectKey,
  }),
})
export type PendingApproval = z.infer<typeof PendingApproval>

/** Path params for task routes. */
export const TaskRef = z.string().min(1)

/** `blocked.kind` of a task held by the project's approval gate. */
export const TASK_APPROVAL_KIND = "approval"
/** `blocked.kind` of a task blocked with a question for a person. */
export const TASK_QUESTION_KIND = "question"
