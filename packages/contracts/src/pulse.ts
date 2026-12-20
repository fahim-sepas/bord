import { z } from "zod"
import { ActorRef } from "./actors.ts"
import { DateOnly, Id, Timestamp } from "./common.ts"
import { IssueKey, IssueState, Label, Priority } from "./issues.ts"
import { ProjectKey, ProjectRef } from "./projects.ts"
import { Task } from "./tasks.ts"

export const PulseQuery = z.object({
  project: ProjectRef.optional(),
})
export type PulseQuery = z.input<typeof PulseQuery>

export const PulseIssueSummary = z.object({
  id: Id,
  key: IssueKey,
  title: z.string(),
  state: IssueState,
  priority: Priority,
  projectId: Id,
  projectKey: ProjectKey,
  assigneeUserId: Id.nullable(),
  labels: z.array(Label),
  dueDate: DateOnly.nullable(),
  updatedAt: Timestamp,
})
export type PulseIssueSummary = z.infer<typeof PulseIssueSummary>

export const PulseAttentionKind = z.enum(["question", "approval", "review", "failed"])
export type PulseAttentionKind = z.infer<typeof PulseAttentionKind>

export const PulseAttentionItem = z.object({
  id: z.string(),
  kind: PulseAttentionKind,
  leverage: z.number().int().nonnegative(),
  waitingSince: Timestamp,
  issue: PulseIssueSummary,
  task: Task.nullable(),
  completedTasks: z.array(Task),
})
export type PulseAttentionItem = z.infer<typeof PulseAttentionItem>

export const PulseTaskWithIssue = z.object({
  task: Task,
  issue: PulseIssueSummary,
})
export type PulseTaskWithIssue = z.infer<typeof PulseTaskWithIssue>

export const PulseReadyTask = z.object({
  task: Task,
  issue: PulseIssueSummary,
  downstreamCount: z.number().int().nonnegative(),
})
export type PulseReadyTask = z.infer<typeof PulseReadyTask>

export const PulseAgentStatus = z.object({
  actor: ActorRef,
  active: z.array(PulseTaskWithIssue),
  blockedCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  lastActiveAt: Timestamp,
})
export type PulseAgentStatus = z.infer<typeof PulseAgentStatus>

export const PulseSummary = z.object({
  activeLeases: z.number().int().nonnegative(),
  blockedQuestions: z.number().int().nonnegative(),
  awaitingApproval: z.number().int().nonnegative(),
  readyReview: z.number().int().nonnegative(),
  failedTasks: z.number().int().nonnegative(),
  readyTasks: z.number().int().nonnegative(),
  waitingTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  autonomyPercent: z.number().int().min(0).max(100),
})
export type PulseSummary = z.infer<typeof PulseSummary>

export const Pulse = z.object({
  generatedAt: Timestamp,
  summary: PulseSummary,
  attention: z.array(PulseAttentionItem),
  agents: z.array(PulseAgentStatus),
  readyQueue: z.array(PulseReadyTask),
})
export type Pulse = z.infer<typeof Pulse>

export const PulseSummaryResponse = z.object({
  generatedAt: Timestamp,
  summary: PulseSummary,
  attentionCount: z.number().int().nonnegative(),
})
export type PulseSummaryResponse = z.infer<typeof PulseSummaryResponse>
