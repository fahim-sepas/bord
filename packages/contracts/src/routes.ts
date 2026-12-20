import { z } from "zod"
import { ActivityPage, ActivityQuery } from "./activity.ts"
import {
  AgentKey,
  AgentKeyListQuery,
  CreateAgentKey,
  CreatedAgentKey,
} from "./agent-keys.ts"
import { Comment, CommentListQuery, CreateComment } from "./comments.ts"
import { Id, Ok, Page } from "./common.ts"
import { BordEvent, EventStreamQuery } from "./events.ts"
import {
  InboxItem,
  InboxListQuery,
  MarkedInbox,
  MarkInboxRead,
} from "./inbox.ts"
import {
  ArchiveIssue,
  MoveIssue,
  CreateIssue,
  Issue,
  IssueListQuery,
  IssueRef,
  UpdateIssue,
} from "./issues.ts"
import {
  CreateProject,
  Project,
  ProjectListQuery,
  ProjectRef,
  UpdateProject,
} from "./projects.ts"
import { Pulse, PulseQuery, PulseSummaryResponse } from "./pulse.ts"
import { AddRelation, IssueRelation } from "./relations.ts"
import {
  ApprovalListQuery,
  ApproveTask,
  BlockTask,
  CancelTask,
  ClaimedTask,
  ClaimTask,
  CompleteTask,
  CreatedTask,
  CreateTask,
  FailTask,
  ReleaseTask,
  RenewedTask,
  RenewTask,
  Task,
  TaskListQuery,
  PendingApproval,
  TaskRef,
  TaskWait,
  UnblockTask,
  WaitTaskQuery,
} from "./tasks.ts"
import { TimelineEntry, TimelineQuery } from "./timeline.ts"
import { CreateUser, Me, UpdateUser, User, UserPassword } from "./users.ts"
import { CreateSavedView, SavedView, UpdateSavedView } from "./views.ts"
import {
  CreatedWebhook,
  CreateWebhook,
  UpdateWebhook,
  Webhook,
} from "./webhooks.ts"

export type HttpMethod = "GET" | "POST" | "PATCH" | "DELETE"

/**
 * Who may call a route.
 * - `public`: no credentials.
 * - `any`: a person or an agent.
 * - `person`: a person only (agents get 403).
 * - `admin`: a person with the admin role.
 * Handlers may refuse more (e.g. agents can't move an issue to `done`).
 */
export type Access = "public" | "any" | "person" | "admin"

export type RouteDef = {
  method: HttpMethod
  /** Express-style: `/api/v1/issues/:issue`. */
  path: string
  access: Access
  summary: string
  params?: z.ZodObject
  query?: z.ZodType
  body?: z.ZodType
  /** For `stream` routes: the schema of each SSE event's data. */
  response: z.ZodType
  /** Success status. Default 200. */
  status?: 200 | 201
  /** Server-Sent Events instead of one JSON body. */
  stream?: true
}

function route<const R extends RouteDef>(def: R): R {
  return def
}

const issueParams = z.object({ issue: IssueRef })
const taskParams = z.object({ task: TaskRef })
const projectParams = z.object({ project: ProjectRef })
/** A person's id or username. */
const userParams = z.object({ user: z.string().min(1) })
const idParam = <K extends string>(key: K) =>
  z.object({ [key]: Id } as { [P in K]: typeof Id })

/** `GET /healthz` body. */
export const Health = z.object({
  ok: z.literal(true),
  version: z.string(),
})
export type Health = z.infer<typeof Health>

export const DevLogin = z.object({
  /** A user id or a username. */
  user: z.string().min(1),
})
export type DevLogin = z.infer<typeof DevLogin>

/** How people sign in on this server; the web picks its login page from it. */
export const AuthConfig = z.object({
  /** `better-auth`: username + password sessions. `mock`: dev login, no passwords. */
  provider: z.enum(["better-auth", "mock"]),
  /** Whether `POST /api/auth/sign-up/email` accepts new people. */
  signUp: z.boolean(),
})
export type AuthConfig = z.infer<typeof AuthConfig>

/**
 * Every route of the MVP API. The api implements these, the SDK calls them,
 * and nothing else defines an API shape. Names are stable: SDK methods,
 * CLI commands and MCP tools are keyed by them.
 */
export const routes = {
  // ── meta ────────────────────────────────────────────────────────────────
  downloadAttachment: route({
    method: "GET",
    path: "/api/v1/attachments/:attachment",
    access: "any",
    summary: "Download a file from a visible message",
    params: z.object({ attachment: z.string().min(1).max(256) }),
    response: z.custom<Response>(),
  }),
  health: route({
    method: "GET",
    path: "/healthz",
    access: "public",
    summary: "Check API and PostgreSQL availability",
    response: Health,
  }),

  // ── identity ────────────────────────────────────────────────────────────
  // People sign in through better-auth at /api/auth/* (outside this table);
  // these are our own identity routes.
  authConfig: route({
    method: "GET",
    path: "/api/v1/auth/config",
    access: "public",
    summary: "Which sign-in this server uses (better-auth or mock) and whether sign-up is open",
    response: AuthConfig,
  }),
  me: route({
    method: "GET",
    path: "/api/v1/me",
    access: "any",
    summary: "Who this request acts as",
    response: Me,
  }),
  devLogin: route({
    method: "POST",
    path: "/api/v1/dev/login",
    access: "public",
    summary:
      "Dev only (BORD_AUTH=mock): sets the bord_dev_user cookie for a seeded user",
    body: DevLogin,
    response: Me,
  }),
  devLogout: route({
    method: "POST",
    path: "/api/v1/dev/logout",
    access: "public",
    summary: "Dev only: clears the bord_dev_user cookie",
    response: Ok,
  }),

  // ── users ───────────────────────────────────────────────────────────────
  listUsers: route({
    method: "GET",
    path: "/api/v1/users",
    access: "any",
    summary: "Every person (for assignee pickers)",
    response: Page(User),
  }),
  getUser: route({
    method: "GET",
    path: "/api/v1/users/:user",
    access: "any",
    summary: "One person, by id or username",
    params: userParams,
    response: User,
  }),
  createUser: route({
    method: "POST",
    path: "/api/v1/users",
    access: "admin",
    summary: "Add a person; their one-time password is returned once",
    body: CreateUser,
    response: UserPassword,
    status: 201,
  }),
  updateUser: route({
    method: "PATCH",
    path: "/api/v1/users/:user",
    access: "admin",
    summary: "Rename, change role, deactivate or reactivate a person (never leaving no admin)",
    params: userParams,
    body: UpdateUser,
    response: User,
  }),
  resetUserPassword: route({
    method: "POST",
    path: "/api/v1/users/:user/reset-password",
    access: "admin",
    summary: "New one-time password (returned once); signs the person out everywhere",
    params: userParams,
    response: UserPassword,
  }),

  // ── projects ────────────────────────────────────────────────────────────
  listProjects: route({
    method: "GET",
    path: "/api/v1/projects",
    access: "any",
    summary: "Projects (live ones unless archived=true)",
    query: ProjectListQuery,
    response: Page(Project),
  }),
  createProject: route({
    method: "POST",
    path: "/api/v1/projects",
    access: "admin",
    summary: "Create a project",
    body: CreateProject,
    response: Project,
    status: 201,
  }),
  getProject: route({
    method: "GET",
    path: "/api/v1/projects/:project",
    access: "any",
    summary: "One project, by id or key",
    params: projectParams,
    response: Project,
  }),
  updateProject: route({
    method: "PATCH",
    path: "/api/v1/projects/:project",
    access: "admin",
    summary: "Rename, toggle approval gate, archive",
    params: projectParams,
    body: UpdateProject,
    response: Project,
  }),

  // ── issues ──────────────────────────────────────────────────────────────
  listIssues: route({
    method: "GET",
    path: "/api/v1/issues",
    access: "any",
    summary: "Filterable, paginated issue list",
    query: IssueListQuery,
    response: Page(Issue),
  }),
  createIssue: route({
    method: "POST",
    path: "/api/v1/issues",
    access: "any",
    summary: "Create an issue and its thread",
    body: CreateIssue,
    response: Issue,
    status: 201,
  }),
  getIssue: route({
    method: "GET",
    path: "/api/v1/issues/:issue",
    access: "any",
    summary: "One issue, by id or key (API-12)",
    params: issueParams,
    response: Issue,
  }),
  updateIssue: route({
    method: "PATCH",
    path: "/api/v1/issues/:issue",
    access: "any",
    summary:
      "Edit fields; each edit is also posted to the thread. Agents can't set done/canceled",
    params: issueParams,
    body: UpdateIssue,
    response: Issue,
  }),
  moveIssue: route({
    method: "POST",
    path: "/api/v1/issues/:issue/move",
    access: "any",
    summary: "Reorder on the board: place after or before a neighbour, optionally in another state",
    params: issueParams,
    body: MoveIssue,
    response: Issue,
  }),
  archiveIssue: route({
    method: "POST",
    path: "/api/v1/issues/:issue/archive",
    access: "any",
    summary: "Archive (or restore with archived=false)",
    params: issueParams,
    body: ArchiveIssue,
    response: Issue,
  }),
  deleteIssue: route({
    method: "DELETE",
    path: "/api/v1/issues/:issue",
    access: "admin",
    summary: "Hard delete. Admins only; the thread stays",
    params: issueParams,
    response: Ok,
  }),

  // ── relations ───────────────────────────────────────────────────────────
  listRelations: route({
    method: "GET",
    path: "/api/v1/issues/:issue/relations",
    access: "any",
    summary: "Relations, from this issue's side (blocked_by is derived)",
    params: issueParams,
    response: Page(IssueRelation),
  }),
  addRelation: route({
    method: "POST",
    path: "/api/v1/issues/:issue/relations",
    access: "any",
    summary: "Relate this issue to another",
    params: issueParams,
    body: AddRelation,
    response: IssueRelation,
    status: 201,
  }),
  removeRelation: route({
    method: "DELETE",
    path: "/api/v1/issues/:issue/relations/:relation",
    access: "any",
    summary: "Remove a relation",
    params: issueParams.extend({ relation: Id }),
    response: Ok,
  }),

  // ── comments and timeline (thread) ────────────────────────────────
  listComments: route({
    method: "GET",
    path: "/api/v1/issues/:issue/comments",
    access: "any",
    summary: "Comments: replies in the issue's thread",
    params: issueParams,
    query: CommentListQuery,
    response: Page(Comment),
  }),
  createComment: route({
    method: "POST",
    path: "/api/v1/issues/:issue/comments",
    access: "any",
    summary: "Reply in the issue's thread, as the caller",
    params: issueParams,
    body: CreateComment,
    response: Comment,
    status: 201,
  }),
  getTimeline: route({
    method: "GET",
    path: "/api/v1/issues/:issue/timeline",
    access: "any",
    summary: "The thread: comments, issue edits, task changes, in order",
    params: issueParams,
    query: TimelineQuery,
    response: Page(TimelineEntry),
  }),
  listActivity: route({
    method: "GET",
    path: "/api/v1/activity",
    access: "any",
    summary: "What people and agents did across projects, newest first",
    query: ActivityQuery,
    response: ActivityPage,
  }),

  // ── tasks (native lifecycle) ──────────────────────────
  listTasks: route({
    method: "GET",
    path: "/api/v1/issues/:issue/tasks",
    access: "any",
    summary: "The issue's tasks",
    params: issueParams,
    query: TaskListQuery,
    response: Page(Task),
  }),
  createTask: route({
    method: "POST",
    path: "/api/v1/issues/:issue/tasks",
    access: "any",
    summary:
      "Create a task (held for approval when the project requires it and the caller is an agent)",
    params: issueParams,
    body: CreateTask,
    response: CreatedTask,
    status: 201,
  }),
  getTask: route({
    method: "GET",
    path: "/api/v1/tasks/:task",
    access: "any",
    summary: "One task",
    params: taskParams,
    response: Task,
  }),
  claimTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/claim",
    access: "any",
    summary: "Claim (lease) a ready task",
    params: taskParams,
    body: ClaimTask,
    response: ClaimedTask,
  }),
  renewTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/renew",
    access: "any",
    summary: "Extend a claim's lease",
    params: taskParams,
    body: RenewTask,
    response: RenewedTask,
  }),
  releaseTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/release",
    access: "any",
    summary: "Give a claimed task back (ready again)",
    params: taskParams,
    body: ReleaseTask,
    response: Task,
  }),
  completeTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/complete",
    access: "any",
    summary: "Complete with a required result note",
    params: taskParams,
    body: CompleteTask,
    response: Task,
  }),
  failTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/fail",
    access: "any",
    summary: "Give up, with why",
    params: taskParams,
    body: FailTask,
    response: Task,
  }),
  blockTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/block",
    access: "any",
    summary: "Block with a question for a person (issue needs input)",
    params: taskParams,
    body: BlockTask,
    response: Task,
  }),
  waitTask: route({
    method: "GET",
    path: "/api/v1/tasks/:task/wait",
    access: "any",
    summary: "Hold until the task's state changes (e.g. a person answers its question), up to a timeout",
    params: taskParams,
    query: WaitTaskQuery,
    response: TaskWait,
  }),
  unblockTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/unblock",
    access: "any",
    summary: "Answer and unblock",
    params: taskParams,
    body: UnblockTask,
    response: Task,
  }),
  cancelTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/cancel",
    access: "any",
    summary: "Call a task off",
    params: taskParams,
    body: CancelTask,
    response: Task,
  }),
  listApprovals: route({
    method: "GET",
    path: "/api/v1/approvals",
    access: "person",
    summary: "Tasks held by the approval gate across live projects, oldest first",
    query: ApprovalListQuery,
    response: Page(PendingApproval),
  }),
  getPulse: route({
    method: "GET",
    path: "/api/v1/pulse",
    access: "any",
    summary:
      "Live human-agent collaboration pulse: attention queue, active agent leases, ready queue, and health summary",
    query: PulseQuery,
    response: Pulse,
  }),
  getPulseSummary: route({
    method: "GET",
    path: "/api/v1/pulse/summary",
    access: "any",
    summary: "Compact live pulse totals and attention count from per-issue aggregates",
    query: PulseQuery,
    response: PulseSummaryResponse,
  }),
  reopenTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/reopen",
    access: "person",
    summary: "Retry a failed task in place",
    params: taskParams,
    body: z.object({guidance:z.string().trim().max(10000).optional()}),
    response: Task,
  }),
  approveTask: route({
    method: "POST",
    path: "/api/v1/tasks/:task/approve",
    access: "person",
    summary: "Release a task held by the approval gate",
    params: taskParams,
    body: ApproveTask,
    response: Task,
  }),

  // ── saved views ─────────────────────────────────────────────────────────
  listSavedViews: route({
    method: "GET",
    path: "/api/v1/views",
    access: "person",
    summary: "The caller's saved views",
    response: Page(SavedView),
  }),
  createSavedView: route({
    method: "POST",
    path: "/api/v1/views",
    access: "person",
    summary: "Save a filter",
    body: CreateSavedView,
    response: SavedView,
    status: 201,
  }),
  getSavedView: route({
    method: "GET",
    path: "/api/v1/views/:view",
    access: "person",
    summary: "One saved view",
    params: idParam("view"),
    response: SavedView,
  }),
  updateSavedView: route({
    method: "PATCH",
    path: "/api/v1/views/:view",
    access: "person",
    summary: "Rename or change a saved view",
    params: idParam("view"),
    body: UpdateSavedView,
    response: SavedView,
  }),
  deleteSavedView: route({
    method: "DELETE",
    path: "/api/v1/views/:view",
    access: "person",
    summary: "Delete a saved view",
    params: idParam("view"),
    response: Ok,
  }),

  // ── inbox ───────────────────────────────────────────────────────────────
  listInbox: route({
    method: "GET",
    path: "/api/v1/inbox",
    access: "any",
    summary: "The caller's inbox, newest first (an agent reads its owner's)",
    query: InboxListQuery,
    response: Page(InboxItem),
  }),
  markInboxRead: route({
    method: "POST",
    path: "/api/v1/inbox/read",
    access: "any",
    summary: "Mark items (or everything) read/unread (an agent marks its owner's)",
    body: MarkInboxRead,
    response: MarkedInbox,
  }),

  // ── agent keys ──────────────────────────────────────────────────────────
  listAgentKeys: route({
    method: "GET",
    path: "/api/v1/agent-keys",
    access: "person",
    summary: "The caller's agent keys (admins: all=true for everyone's)",
    query: AgentKeyListQuery,
    response: Page(AgentKey),
  }),
  createAgentKey: route({
    method: "POST",
    path: "/api/v1/agent-keys",
    access: "person",
    summary: "Create a key; the plaintext is returned once",
    body: CreateAgentKey,
    response: CreatedAgentKey,
    status: 201,
  }),
  revokeAgentKey: route({
    method: "POST",
    path: "/api/v1/agent-keys/:agentKey/revoke",
    access: "person",
    summary: "Revoke a key (its owner or an admin)",
    params: idParam("agentKey"),
    response: AgentKey,
  }),

  // ── webhooks (admin) ────────────────────────────────────────────────────
  listWebhooks: route({
    method: "GET",
    path: "/api/v1/webhooks",
    access: "admin",
    summary: "Outgoing webhooks",
    response: Page(Webhook),
  }),
  createWebhook: route({
    method: "POST",
    path: "/api/v1/webhooks",
    access: "admin",
    summary: "Add an outgoing webhook; the secret is returned once",
    body: CreateWebhook,
    response: CreatedWebhook,
    status: 201,
  }),
  getWebhook: route({
    method: "GET",
    path: "/api/v1/webhooks/:webhook",
    access: "admin",
    summary: "One webhook",
    params: idParam("webhook"),
    response: Webhook,
  }),
  updateWebhook: route({
    method: "PATCH",
    path: "/api/v1/webhooks/:webhook",
    access: "admin",
    summary: "Change a webhook",
    params: idParam("webhook"),
    body: UpdateWebhook,
    response: Webhook,
  }),
  deleteWebhook: route({
    method: "DELETE",
    path: "/api/v1/webhooks/:webhook",
    access: "admin",
    summary: "Delete a webhook",
    params: idParam("webhook"),
    response: Ok,
  }),

  // ── live updates ────────────────────────────────────────────────────────
  events: route({
    method: "GET",
    path: "/api/v1/events",
    access: "any",
    summary: "Server-Sent Events: one BordEvent per message",
    query: EventStreamQuery,
    response: BordEvent,
    stream: true,
  }),
} as const satisfies Record<string, RouteDef>

export type Routes = typeof routes
export type RouteName = keyof Routes

type Infer<T> = T extends z.ZodType ? z.input<T> : undefined
type Out<T> = T extends z.ZodType ? z.output<T> : undefined

/** What a client sends for a route. */
export type RouteParams<N extends RouteName> = Infer<Routes[N] extends { params: infer P } ? P : undefined>
export type RouteQuery<N extends RouteName> = Infer<Routes[N] extends { query: infer Q } ? Q : undefined>
export type RouteBody<N extends RouteName> = Infer<Routes[N] extends { body: infer B } ? B : undefined>
/** What the server answers (each SSE event's data for `stream` routes). */
export type RouteResponse<N extends RouteName> = Out<Routes[N]["response"]>

/** What a handler receives, after parsing. */
export type ParsedParams<N extends RouteName> = Out<Routes[N] extends { params: infer P } ? P : undefined>
export type ParsedQuery<N extends RouteName> = Out<Routes[N] extends { query: infer Q } ? Q : undefined>
export type ParsedBody<N extends RouteName> = Out<Routes[N] extends { body: infer B } ? B : undefined>

/** `/api/v1/issues/:issue` + `{ issue: "API-1" }` → `/api/v1/issues/API-1`. */
export function buildPath(path: string, params: Record<string, string> = {}): string {
  return path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
    const value = params[key]
    if (value === undefined) throw new Error(`missing path param :${key} for ${path}`)
    return encodeURIComponent(value)
  })
}
