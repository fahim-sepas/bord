// Contract-shaped fixtures. The CLI doesn't validate responses, but keeping
// these honest catches drift between the CLI and @bord/contracts.
import type {
  ActorRef,
  InboxItem,
  Issue,
  Me,
  Project,
  Task,
  User,
} from "@bord/contracts"

export const USER_ID = "0193a000-0000-7000-8000-000000000001"
export const ALICE_ID = "0193a000-0000-7000-8000-000000000003"
export const PROJECT_ID = "0193a000-0000-7000-8000-000000000002"
export const AT = "2026-12-05T12:00:00.000Z"
export const LATER = "2026-12-05T14:05:00.000Z"

export const ronin: User = {
  id: USER_ID,
  username: "ronin",
  displayName: "Ronin",
  email: "ronin@bord.local",
  role: "admin",
  avatarUrl: null,
  deactivatedAt: null,
  createdAt: AT,
}

export const alice: User = {
  id: ALICE_ID,
  username: "alice",
  displayName: "Alice Martin",
  email: "alice@bord.local",
  role: "member",
  avatarUrl: null,
  deactivatedAt: null,
  createdAt: AT,
}

export const actor: ActorRef = {
  kind: "user",
  userId: USER_ID,
  username: "ronin",
  displayName: "Ronin",
  boardActorId: `bord:user:${USER_ID}`,
}

export const agentActor: ActorRef = {
  kind: "agent",
  agentKeyId: null,
  agentName: "claude",
  ownerUserId: USER_ID,
  ownerUsername: "ronin",
  displayName: "claude via ronin",
  boardActorId: `bord:user:${USER_ID}+claude`,
}

export function me(): Me {
  return { actor, user: ronin, projectScope: null }
}

export function project(overrides: Partial<Project> = {}): Project {
  return {
    id: PROJECT_ID,
    key: "API",
    name: "API Gateway",
    description: "The public api.",
    requireAgentTaskApproval: false,
    boardChannel: "projects/api",
    archived: false,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

export function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "0193a000-0000-7000-8000-000000000010",
    projectId: PROJECT_ID,
    projectKey: "API",
    number: 12,
    key: "API-12",
    title: "Exchange agent keys for short-lived JWTs",
    description: "Agents currently send their key on every request.",
    state: "in_progress",
    priority: "high",
    assigneeUserId: USER_ID,
    labels: ["type=feature", "area=auth"],
    dueDate: null,
    estimate: 5,
    needsInput: true,
    boardThreadId: "42",
    rank: "a0",
    createdBy: actor,
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

export function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    issueId: "0193a000-0000-7000-8000-000000000010",
    text: "Add the retry loop",
    state: "ready",
    labels: [],
    createdBy: actor,
    assignedTo: null,
    needs: [],
    claim: null,
    blocked: null,
    result: null,
    reason: null,
    awaitingApproval: false,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

export function inboxItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "0193a000-0000-7000-8000-000000000020",
    userId: USER_ID,
    kind: "needs_input",
    issueId: "0193a000-0000-7000-8000-000000000010",
    issueKey: "API-12",
    issueTitle: "Exchange agent keys for short-lived JWTs",
    actor: agentActor,
    summary: "claude asks: which repo should this land in?",
    createdAt: AT,
    readAt: null,
    ...overrides,
  }
}

export function page<T>(items: T[], nextCursor: string | null = null) {
  return { items, nextCursor }
}
