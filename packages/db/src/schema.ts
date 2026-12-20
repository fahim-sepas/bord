import type { ActorRef, ActivityEntry, TaskState } from "@bord/contracts"
import { sql } from "drizzle-orm"
import {
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgSchema,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core"
import { uuidv7 } from "./uuid.ts"

export const bord = pgSchema("bord")

const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" })

const id = () =>
  uuid("id")
    .primaryKey()
    .$defaultFn(() => uuidv7())
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
const updatedAt = () =>
  timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date())

export const roleEnum = bord.enum("role", ["admin", "member"])
export const issueStateEnum = bord.enum("issue_state", [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
])
export const priorityEnum = bord.enum("priority", ["urgent", "high", "medium", "low", "none"])
export const relationTypeEnum = bord.enum("relation_type", ["blocks", "relates_to", "duplicate_of"])
export const inboxKindEnum = bord.enum("inbox_kind", [
  "assigned",
  "mentioned",
  "state_changed",
  "commented",
  "needs_input",
  "task_completed",
  "task_failed",
])
export const viewLayoutEnum = bord.enum("view_layout", ["list", "kanban"])

/**
 * People. Also better-auth's `user` model (apps/api/src/auth/better-auth.ts maps
 * `name` → displayName and `image` → avatarUrl; `username` comes from its
 * username plugin). LDAP can later provision rows here on first login.
 */
export const users = bord.table("users", {
  id: id(),
  /** Lowercase login name. better-auth's username plugin normalizes it. */
  username: text("username").notNull().unique(),
  displayName: text("display_name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  role: roleEnum("role").notNull().default("member"),
  avatarUrl: text("avatar_url"),
  /** Subject from an external identity provider (LDAP DN/uid), once one lands. */
  externalId: text("external_id").unique(),
  /** Set by an admin: no sign-in, agent keys refused. Null while active. */
  deactivatedAt: timestamp("deactivated_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/** better-auth: one row per signed-in browser. The cookie carries `token`. */
export const sessions = bord.table(
  "sessions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    token: text("token").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("sessions_user").on(t.userId)]
)

/**
 * better-auth: how a person signs in. `provider_id = 'credential'` holds the
 * password hash (scrypt); an LDAP or OIDC provider adds its own row later.
 */
export const accounts = bord.table(
  "accounts",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The provider's id for the person; the user id for `credential`. */
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("accounts_user").on(t.userId), uniqueIndex("accounts_provider").on(t.providerId, t.accountId)]
)

/** better-auth: short-lived tokens (password reset, email verification). */
export const verifications = bord.table(
  "verifications",
  {
    id: id(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("verifications_identifier").on(t.identifier)]
)

export const projects = bord.table("projects", {
  id: id(),
  key: text("key").notNull().unique(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  requireAgentTaskApproval: boolean("require_agent_task_approval").notNull().default(false),
  /** `projects/<key lowercased>`: stable lowercase channel slug. */
  boardChannel: text("board_channel").notNull().unique(),
  /** Last issue number handed out; bumped with UPDATE … RETURNING. */
  issueSeq: integer("issue_seq").notNull().default(0),
  archivedAt: timestamp("archived_at", { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/** Agent credentials. Only a SHA-256 of the key is kept. */
export const agentKeys = bord.table(
  "agent_keys",
  {
    id: id(),
    name: text("name").notNull(),
    ownerUserId: uuid("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Null: every project. */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    prefix: text("prefix").notNull(),
    hashedKey: text("hashed_key").notNull().unique(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [index("agent_keys_owner").on(t.ownerUserId)]
)

export const issues = bord.table(
  "issues",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    state: issueStateEnum("state").notNull().default("backlog"),
    priority: priorityEnum("priority").notNull().default("none"),
    assigneeUserId: uuid("assignee_user_id").references(() => users.id, { onDelete: "set null" }),
    /** `key=value` strings. */
    labels: text("labels")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    dueDate: date("due_date", { mode: "string" }),
    estimate: smallint("estimate"),
    /** Derived by the worker from the issue's tasks (a task blocked on a question). */
    needsInput: boolean("needs_input").notNull().default(false),
    /**
     * Manual order within the project (the Kanban board's order in each
     * column): a fractional index key, so a move rewrites one row. Compared
     * bytewise: the column is `COLLATE "C"` (migration 0005).
     */
    rank: text("rank").notNull(),
    /** Public timeline root ID retained for existing clients. */
    boardThreadId: text("board_thread_id").unique(),
    /** The human accountable: the caller, or the owner of the caller's agent key. */
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    createdByAgentKeyId: uuid("created_by_agent_key_id").references(() => agentKeys.id, {
      onDelete: "set null",
    }),
    /** Snapshot of the agent's name, so "claude via ronin" survives key deletion. */
    createdByAgentName: text("created_by_agent_name"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    search: tsvector("search").generatedAlwaysAs(
      sql`setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(description, '')), 'B')`
    ),
  },
  (t) => [
    uniqueIndex("issues_project_number").on(t.projectId, t.number),
    index("issues_project_state").on(t.projectId, t.state),
    uniqueIndex("issues_project_rank").on(t.projectId, t.rank),
    index("issues_assignee").on(t.assigneeUserId),
    index("issues_updated").on(t.updatedAt, t.id),
    index("issues_created").on(t.createdAt, t.id),
    index("issues_rank").on(sql`${t.rank} collate "C"`, t.id),
    index("issues_labels").using("gin", t.labels),
    index("issues_search").using("gin", t.search),
    check("issues_estimate", sql`${t.estimate} is null or ${t.estimate} in (1, 2, 3, 5, 8)`),
  ]
)

/** Stored one way: `blocked_by` is `blocks` read from the other issue. */
export const issueRelations = bord.table(
  "issue_relations",
  {
    id: id(),
    type: relationTypeEnum("type").notNull(),
    fromIssueId: uuid("from_issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    toIssueId: uuid("to_issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    createdByUserId: uuid("created_by_user_id")
      .notNull()
      .references(() => users.id),
    createdByAgentName: text("created_by_agent_name"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("issue_relations_unique").on(t.type, t.fromIssueId, t.toIssueId),
    // blocks/relates_to are unordered pairs; duplicate_of stays directional.
    uniqueIndex("issue_relations_unordered")
      .on(t.type, sql`least(${t.fromIssueId}, ${t.toIssueId})`, sql`greatest(${t.fromIssueId}, ${t.toIssueId})`)
      .where(sql`${t.type} in ('blocks', 'relates_to')`),
    index("issue_relations_to").on(t.toIssueId),
    check("issue_relations_not_self", sql`${t.fromIssueId} <> ${t.toIssueId}`),
  ]
)

export const savedViews = bord.table(
  "saved_views",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** A SavedViewFilter from @bord/contracts. */
    filter: jsonb("filter").notNull().default({}),
    layout: viewLayoutEnum("layout").notNull().default("list"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("saved_views_user").on(t.userId)]
)

export const inboxItems = bord.table(
  "inbox_items",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceEventId: bigint("source_event_id", { mode: "number" }),
    taskId: text("task_id"),
    requestKind: text("request_kind"),
    kind: inboxKindEnum("kind").notNull(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorAgentName: text("actor_agent_name"),
    summary: text("summary").notNull(),
    createdAt: createdAt(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    index("inbox_items_user_created").on(t.userId, t.createdAt, t.sourceEventId, t.id),
    uniqueIndex("inbox_event_recipient").on(t.sourceEventId, t.userId, t.kind),
  ]
)

/** Outgoing webhooks. Schema only in the foundation; delivery is the worker's. */
export const webhooks = bord.table("webhooks", {
  id: id(),
  url: text("url").notNull(),
  secret: text("secret").notNull(),
  /** BordEventType values; empty means all. */
  events: text("events")
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
  active: boolean("active").notNull().default(true),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
})

/**
 * Outbox of bord events (BordEvent in @bord/contracts). The api appends in the
 * same transaction as the change; `id` is the SSE cursor; the worker delivers
 * webhooks from it.
 */
export const eventLog = bord.table(
  "event_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    type: text("type").notNull(),
    actorUserId: uuid("actor_user_id"),
    actorAgentName: text("actor_agent_name"),
    projectId: uuid("project_id"),
    issueId: uuid("issue_id"),
    messageId: text("message_id"),
    /** For per-user events (inbox): only this user receives it. */
    userId: uuid("user_id"),
    /** Event payload (BordEvent.data in contracts). */
    data: jsonb("data").notNull().default({}),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("event_log_issue").on(t.issueId, t.id)]
)

/**
 * Durable per-consumer positions and one-time migration progress.
 */
export const workerCursors = bord.table("worker_cursors", {
  name: text("name").primaryKey(),
  position: text("position").notNull(),
  updatedAt: updatedAt(),
})

/**
 * One outgoing webhook delivery: an event for a webhook, with its attempts.
 * The worker retries `pending` ones with backoff until `delivered` or `failed`.
 */
export const webhookDeliveries = bord.table(
  "webhook_deliveries",
  {
    id: id(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhooks.id, { onDelete: "cascade" }),
    eventId: bigint("event_id", { mode: "number" }).notNull(),
    eventType: text("event_type").notNull(),
    /** `pending` (to try, at `next_attempt_at`), `delivered`, or `failed` (gave up). */
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    /** Identifies the current delivery attempt's owner for stale-attempt protection. */
    claimToken: uuid("claim_token"),
    /** Retry/lease time: pending deliveries are due at this instant. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    /** HTTP status of the last attempt, null when it didn't get one. */
    responseStatus: integer("response_status"),
    lastError: text("last_error"),
    createdAt: createdAt(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("webhook_deliveries_unique").on(t.webhookId, t.eventId),
    index("webhook_deliveries_due").on(t.status, t.nextAttemptAt),
    index("webhook_deliveries_hook_due")
      .on(t.webhookId, t.nextAttemptAt, t.id)
      .where(sql`${t.status} = 'pending'`),
  ]
)

export type UserRow = typeof users.$inferSelect
export type SessionRow = typeof sessions.$inferSelect
export type AccountRow = typeof accounts.$inferSelect
export type ProjectRow = typeof projects.$inferSelect
export type IssueRow = typeof issues.$inferSelect
export type NewIssueRow = typeof issues.$inferInsert
export type IssueRelationRow = typeof issueRelations.$inferSelect
export type AgentKeyRow = typeof agentKeys.$inferSelect
export type SavedViewRow = typeof savedViews.$inferSelect
export type InboxItemRow = typeof inboxItems.$inferSelect
export type WebhookRow = typeof webhooks.$inferSelect
export type EventLogRow = typeof eventLog.$inferSelect
export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect

// Imported decimal IDs and new IDs share one namespace across native resources.
export const messageIdSequence = bord.sequence("message_id_seq")
const messageId = () =>
  text("id")
    .primaryKey()
    .default(sql`nextval('bord.message_id_seq')::text`)

export const tasks = bord.table(
  "tasks",
  {
    id: messageId(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    state: text("state").$type<TaskState>().notNull(),
    labels: text("labels")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdBy: jsonb("created_by").$type<ActorRef>(),
    lastActor: jsonb("last_actor").$type<ActorRef>(),
    lastActorAt: timestamp("last_actor_at", { withTimezone: true }),
    assignedTo: text("assigned_to"),
    claimActor: jsonb("claim_actor").$type<ActorRef>(),
    claimUntil: timestamp("claim_until", { withTimezone: true }),
    epoch: integer("epoch").notNull().default(0),
    tokenHash: text("token_hash"),
    blockedKind: text("blocked_kind"),
    blockedReason: text("blocked_reason"),
    result: text("result"),
    reason: text("reason"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("tasks_issue_state").on(t.issueId, t.state),
    index("tasks_issue_page").on(t.issueId, t.createdAt, sql`(${t.id}::numeric)`),
    index("tasks_expiration")
      .on(t.claimUntil)
      .where(sql`${t.state} = 'claimed'`),
    index("tasks_approvals")
      .on(t.createdAt, sql`(${t.id}::numeric)`)
      .where(sql`${t.blockedKind} = 'approval'`),
    check("tasks_state", sql`${t.state} IN ('waiting','ready','claimed','blocked','completed','failed','canceled')`),
    check(
      "tasks_proof",
      sql`CASE WHEN ${t.state} = 'claimed'
    THEN ${t.claimActor} IS NOT NULL AND ${t.claimUntil} IS NOT NULL AND ${t.tokenHash} IS NOT NULL
    ELSE ${t.claimActor} IS NULL AND ${t.claimUntil} IS NULL AND ${t.tokenHash} IS NULL END`
    ),
  ]
)
export type TaskRow = typeof tasks.$inferSelect

/**
 * Maintained transactionally from bord.tasks by migration 0011's triggers.
 * blocked includes approvals; canceled tasks are not counted. `claimed` is
 * the stored state regardless of whether the lease has lapsed.
 */
export const issueTaskCounts = bord.table(
  "issue_task_counts",
  {
    issueId: uuid("issue_id")
      .primaryKey()
      .references(() => issues.id, { onDelete: "cascade" }),
    ready: integer("ready").notNull().default(0),
    claimed: integer("claimed").notNull().default(0),
    waiting: integer("waiting").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    blocked: integer("blocked").notNull().default(0),
    approvals: integer("approvals").notNull().default(0),
    completed: integer("completed").notNull().default(0),
  },
  (t) => [
    check(
      "issue_task_counts_nonnegative",
      sql`${t.ready} >= 0 AND ${t.claimed} >= 0 AND ${t.waiting} >= 0 AND ${t.failed} >= 0 AND ${t.blocked} >= 0 AND ${t.approvals} >= 0 AND ${t.completed} >= 0`
    ),
  ]
)
export type IssueTaskCountRow = typeof issueTaskCounts.$inferSelect

export const taskDependencies = bord.table(
  "task_dependencies",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    needsId: text("needs_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
  },
  (t) => [
    uniqueIndex("task_dependencies_pair").on(t.taskId, t.needsId),
    index("task_dependents").on(t.needsId),
    check("task_dependency_not_self", sql`${t.taskId} <> ${t.needsId}`),
  ]
)

// Historical references remain readable after deleting the corresponding issue.
export const messages = bord.table(
  "messages",
  {
    id: messageId(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id"),
    taskId: text("task_id"),
    parentId: text("parent_id"),
    body: text("body").notNull(),
    author: jsonb("author").$type<ActorRef>(),
    authorDisplay: text("author_display").notNull(),
    createdAt: createdAt(),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deleted: boolean("deleted").notNull().default(false),
  },
  (t) => [
    index("messages_issue_thread").on(t.issueId, t.taskId, sql`(${t.id}::numeric)`),
    index("messages_task")
      .on(t.taskId, sql`(${t.id}::numeric)`)
      .where(sql`${t.taskId} is not null`),
  ]
)
export type MessageRow = typeof messages.$inferSelect

export const attachments = bord.table(
  "attachments",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id").notNull(),
    name: text("name").notNull(),
    contentType: text("content_type").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    objectKey: text("object_key").notNull(),
  },
  (t) => [index("attachments_message").on(t.messageId)]
)

export const activity = bord.table(
  "activity",
  {
    position: bigserial("position", { mode: "number" }).primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id"),
    taskId: text("task_id"),
    entry: jsonb("entry").$type<ActivityEntry>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("activity_issue").on(t.issueId, t.position), index("activity_project").on(t.projectId, t.position)]
)
export type ActivityRow = typeof activity.$inferSelect

/** Only digests and public IDs are kept. Never persist a reply carrying a claim secret. */
export const createRequests = bord.table("create_requests", {
  key: text("key").primaryKey(),
  fingerprint: text("fingerprint").notNull(),
  resourceId: text("resource_id").notNull(),
  createdAt: createdAt(),
})
