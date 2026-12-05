import type {
  Estimate,
  InboxKind,
  IssueState,
  Priority,
  TaskState,
} from "@bord/contracts"

export const ISSUE_STATES: readonly IssueState[] = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
]

export const STATE_LABEL: Record<IssueState, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
  canceled: "Canceled",
}

/** Text color class for the state icon. */
export const STATE_COLOR: Record<IssueState, string> = {
  backlog: "text-muted-foreground",
  todo: "text-foreground/70",
  in_progress: "text-amber-500",
  in_review: "text-sky-500",
  done: "text-emerald-500",
  canceled: "text-muted-foreground/70",
}

export const PRIORITIES: readonly Priority[] = [
  "urgent",
  "high",
  "medium",
  "low",
  "none",
]

export const PRIORITY_LABEL: Record<Priority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
}

export const PRIORITY_RANK: Record<Priority, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
}

export const ESTIMATES: readonly Estimate[] = [1, 2, 3, 5, 8]

export const TASK_STATES: readonly TaskState[] = [
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
]

export const TASK_STATE_LABEL: Record<TaskState, string> = {
  waiting: "Waiting",
  ready: "Ready",
  claimed: "Claimed",
  blocked: "Blocked",
  completed: "Completed",
  failed: "Failed",
  canceled: "Canceled",
}

/** Badge classes per task state; colors carry meaning, the label always shows too. */
export const TASK_STATE_TONE: Record<TaskState, string> = {
  waiting: "bg-muted text-muted-foreground",
  ready: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
  claimed: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  blocked: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  completed: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  failed: "bg-destructive/15 text-destructive",
  canceled: "bg-muted text-muted-foreground line-through",
}

export const INBOX_KIND_LABEL: Record<InboxKind, string> = {
  assigned: "Assigned to you",
  mentioned: "Mentioned you",
  state_changed: "State changed",
  commented: "New comment",
  needs_input: "Needs your input",
  task_completed: "Task completed",
  task_failed: "Task failed",
}

export function isClosedState(state: IssueState) {
  return state === "done" || state === "canceled"
}

export function isTaskOpen(state: TaskState) {
  return state !== "completed" && state !== "failed" && state !== "canceled"
}
