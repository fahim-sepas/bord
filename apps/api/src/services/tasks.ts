/**
 * Tasks are board tasks, not rows of ours: each is a task thread in the
 * project's channel, labelled `bord.issue=<issue id>`. Every operation here is
 * proxied to board through the gateway *as the caller*, so claims, leases,
 * fencing and ownership are board's. After a change we append `task.changed`
 * to the event log and re-derive the issue's state (services/derived-state.ts).
 */
import {
  type ActorRef,
  boardActorId,
  type ClaimedTask,
  type CreatedTask,
  issueKey,
  type IssueState,
  type ParsedBody,
  type ParsedQuery,
  type RenewedTask,
  type Task,
  type TaskCounts,
  TASK_APPROVAL_KIND,
  TASK_ISSUE_LABEL,
  TASK_QUESTION_KIND,
  type TaskState,
} from "@bord/contracts"
import { type Db, eventLog, issues, projects } from "@bord/db"
import type { Board, MessageView, TasksPage } from "@vercel/board"
import { and, desc, eq, inArray, isNull, type SQL } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import type { BoardActorClient } from "../board/gateway.ts"
import type { BoardService } from "../board/index.ts"
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts"
import { actorRef, resolveBoardActors } from "./actors.ts"
import { applyDerivedState, type DerivedTrigger, recordEvent } from "./derived-state.ts"
import { findProject } from "./projects.ts"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY = /^([A-Z][A-Z0-9]{1,9})-([1-9][0-9]*)$/

/** Board label keys we own (`bord.`) or board owns (`board.`): never user labels. */
const RESERVED_LABEL = /^(bord|board)\./

type Deps = { db: Db; board: BoardService }

/** What task operations need to know about the issue a task belongs to. */
export type IssueContext = {
  id: string
  key: string
  title: string
  state: IssueState
  projectId: string
  channel: string
  requireAgentTaskApproval: boolean
  boardThreadId: string | null
  assigneeUserId: string | null
  createdByUserId: string
  archived: boolean
}

/**
 * An issue by id or key, as `actor` may see it (null: as the system). Kept
 * here rather than reusing services/issues.ts so tasks don't depend on the
 * issue workstream's internals.
 */
export async function findIssueContext(db: Db, actor: Actor | null, ref: string): Promise<IssueContext> {
  let where: SQL
  if (UUID.test(ref)) where = eq(issues.id, ref)
  else {
    const m = KEY.exec(ref.toUpperCase())
    if (!m) throw notFound(`issue ${ref}`)
    where = and(eq(projects.key, m[1]!), eq(issues.number, Number(m[2])))!
  }
  const [row] = await db
    .select({ issue: issues, project: projects })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(where)
  if (!row) throw notFound(`issue ${ref}`)
  if (actor?.kind === "agent" && actor.projectScope && actor.projectScope !== row.issue.projectId) {
    throw notFound(`issue ${ref}`)
  }
  return {
    id: row.issue.id,
    key: issueKey(row.project.key, row.issue.number),
    title: row.issue.title,
    state: row.issue.state as IssueState,
    projectId: row.project.id,
    channel: row.project.boardChannel,
    requireAgentTaskApproval: row.project.requireAgentTaskApproval,
    boardThreadId: row.issue.boardThreadId,
    assigneeUserId: row.issue.assigneeUserId,
    createdByUserId: row.issue.createdByUserId,
    archived: row.issue.archivedAt !== null,
  }
}

// ── views ───────────────────────────────────────────────────────────────────

/**
 * The state as clients should see it. Board keeps a claim whose lease ran out
 * as `claimed` until someone claims again (or its in-process timer fires,
 * which a restart loses), but such a task is claimable: we show it `ready`.
 */
export function effectiveState(message: MessageView, now = Date.now()): TaskState {
  const task = message.task!
  if (task.state === "claimed" && task.claim && Date.parse(task.claim.until) <= now) return "ready"
  return task.state as TaskState
}

function userLabels(labels: Record<string, string>): string[] {
  return Object.entries(labels)
    .filter(([k]) => !RESERVED_LABEL.test(k))
    .map(([k, v]) => `${k}=${v}`)
}

/** Board actor ids a task view mentions, to resolve in one query. */
function actorIdsOf(message: MessageView): string[] {
  const task = message.task!
  return [task.by, ...(task.claim ? [task.claim.actor] : [])]
}

export type TaskViewMeta = {
  updatedAt?: string | null
  lastActor?: ActorRef | null
}

export function toTask(
  message: MessageView,
  actors: Map<string, ActorRef | null>,
  now = Date.now(),
  meta?: TaskViewMeta
): Task {
  const task = message.task!
  const state = effectiveState(message, now)
  const claim = state === "claimed" && task.claim ? task.claim : null
  const createdBy = actors.get(task.by) ?? null
  const claimView = claim ? { actor: claim.actor, claimedBy: actors.get(claim.actor) ?? null, until: claim.until } : null
  const fallbackClaimActor = task.claim ? (actors.get(task.claim.actor) ?? null) : null
  const lastActor = claimView?.claimedBy ?? meta?.lastActor ?? fallbackClaimActor ?? createdBy
  const baseUpdatedAt = message.editedAt ?? message.createdAt
  const updatedAt =
    meta?.updatedAt && Date.parse(meta.updatedAt) > Date.parse(baseUpdatedAt)
      ? meta.updatedAt
      : baseUpdatedAt
  return {
    id: message.id,
    issueId: message.labels[TASK_ISSUE_LABEL]!,
    text: message.text,
    state,
    labels: userLabels(message.labels),
    createdBy,
    lastActor,
    assignedTo: task.for,
    needs: task.needs,
    claim: claimView,
    blocked: task.blocked ? { kind: task.blocked.kind, reason: task.blocked.reason } : null,
    result: task.result,
    reason: task.reason,
    awaitingApproval: task.state === "blocked" && task.blocked?.kind === TASK_APPROVAL_KIND,
    createdAt: message.createdAt,
    updatedAt,
  }
}

export async function toTasks(db: Db, messages: MessageView[]): Promise<Task[]> {
  if (messages.length === 0) return []
  const taskIds = messages.map((m) => m.id)
  const eventRows = await db
    .select({
      messageId: eventLog.messageId,
      actorUserId: eventLog.actorUserId,
      actorAgentName: eventLog.actorAgentName,
      at: eventLog.at,
    })
    .from(eventLog)
    .where(and(eq(eventLog.type, "task.changed"), inArray(eventLog.messageId, taskIds)))
    .orderBy(desc(eventLog.id))

  const latestAt = new Map<string, Date>()
  const latestActor = new Map<string, { userId: string; agentName: string | null }>()
  for (const row of eventRows) {
    if (!row.messageId) continue
    if (!latestAt.has(row.messageId)) latestAt.set(row.messageId, row.at)
    if (row.actorUserId && !latestActor.has(row.messageId)) {
      latestActor.set(row.messageId, { userId: row.actorUserId, agentName: row.actorAgentName })
    }
  }

  const actorIds = [
    ...messages.flatMap(actorIdsOf),
    ...[...latestActor.values()].map((a) => boardActorId(a.userId)),
  ]
  const actors = await resolveBoardActors(db, actorIds)
  const now = Date.now()
  return messages.map((m) => {
    const evActor = latestActor.get(m.id)
    let eventActorRef: ActorRef | null = null
    if (evActor) {
      const baseUser = actors.get(boardActorId(evActor.userId))
      if (baseUser && baseUser.kind === "user") {
        eventActorRef = actorRef(
          { id: baseUser.userId, username: baseUser.username, displayName: baseUser.displayName },
          evActor.agentName ? { id: null, name: evActor.agentName } : null
        )
      }
    }
    return toTask(m, actors, now, {
      updatedAt: latestAt.get(m.id)?.toISOString() ?? null,
      lastActor: eventActorRef,
    })
  })
}

// ── reading tasks from board ────────────────────────────────────────────────

type TasksQuery = { channel: string; label: string[]; state: string; after?: string; limit: number }

/**
 * Every task of an issue, oldest first, in every state. Issues hold a handful
 * of tasks, so we read them all and page in memory.
 */
export async function issueTaskMessages(
  list: (query: TasksQuery) => Promise<TasksPage>,
  issue: { id: string; channel: string }
): Promise<MessageView[]> {
  const messages = await taskMessages(list, {
    channel: issue.channel,
    label: [`${TASK_ISSUE_LABEL}=${issue.id}`],
  })
  return messages.filter((message) => taskIssueId(message) === issue.id)
}

export async function listChannelTaskMessages(
  list: (query: TasksQuery) => Promise<TasksPage>,
  filter: { channel: string; label: string[]; state?: string }
): Promise<MessageView[]> {
  return taskMessages(list, filter)
}

/**
 * A channel's tasks, oldest first, in every state, paged in memory. One call
 * per page: callers that need a page of issues use it once per channel.
 */
async function taskMessages(
  list: (query: TasksQuery) => Promise<TasksPage>,
  filter: { channel: string; label: string[]; state?: string }
): Promise<MessageView[]> {
  const out: MessageView[] = []
  const limit = 200
  let after: string | undefined
  for (let page = 0; page < 50; page++) {
    const { tasks, cursor } = await list({
      channel: filter.channel,
      label: filter.label,
      state: filter.state ?? "all",
      ...(after ? { after } : {}),
      limit,
    })
    out.push(...tasks.map((t) => t.message))
    if (tasks.length < limit || !cursor || cursor === after) break
    after = cursor
  }
  return out
}

/**
 * Task progress for a page of issues, in one board query per project channel
 * (not one per issue). Tasks are grouped by their `bord.issue` label; canceled
 * ones are left out of `total`. A channel board can't read yields `null` for
 * every issue in it, so a list still renders.
 */
export async function taskCountsForIssues(
  board: BoardService,
  actor: Actor,
  issues: { id: string; channel: string }[],
  now = Date.now()
): Promise<Map<string, TaskCounts | null>> {
  const byChannel = new Map<string, { id: string; counts: TaskCounts }[]>()
  for (const issue of issues) {
    const group = byChannel.get(issue.channel) ?? []
    group.push({ id: issue.id, counts: { total: 0, completed: 0, blocked: 0, awaitingApproval: 0 } })
    byChannel.set(issue.channel, group)
  }

  const counts = new Map<string, TaskCounts | null>()
  const client = board.gateway.as(actor)
  for (const [channel, group] of byChannel) {
    const wanted = new Map(group.map(({ id, counts }) => [id, counts]))
    try {
      // `bord.issue=a|b|c` is board's OR for one label key: one read covers
      // every issue of the channel in the page, including tasks made directly
      // on board (which don't necessarily carry `bord.kind=task`).
      const messages = await taskMessages((query) => client.tasks.list(query), {
        channel,
        label: [`${TASK_ISSUE_LABEL}=${group.map(({ id }) => id).join("|")}`],
      })
      for (const message of messages) {
        const issueId = taskIssueId(message)
        const counters = issueId ? wanted.get(issueId) : undefined
        if (!counters) continue
        const state = effectiveState(message, now)
        if (state === "canceled") continue
        counters.total++
        if (state === "completed") counters.completed++
        else if (state === "blocked") {
          counters.blocked++
          if (message.task!.blocked?.kind === TASK_APPROVAL_KIND) counters.awaitingApproval++
        }
      }
      for (const { id, counts: value } of group) counts.set(id, value)
    } catch (error) {
      console.error(`taskCountsForIssues: couldn't read tasks in ${channel}`, error)
      for (const { id } of group) counts.set(id, null)
    }
  }
  return counts
}

/**
 * Tasks held by the approval gate, oldest first, across live projects. Each
 * project channel is read once as the caller (board's `state=blocked`), then
 * the issues are loaded in one query. A channel board can't read is skipped
 * rather than failing the whole list.
 */
export async function listPendingApprovals(deps: Deps, actor: Actor, query: ParsedQuery<"listApprovals">) {
  const projectRows = query.project
    ? [await findProject(deps.db, actor, query.project)]
    : await deps.db.select().from(projects).where(isNull(projects.archivedAt))
  const liveProjects = projectRows.filter((project) => project.archivedAt === null)

  const client = deps.board.gateway.as(actor)
  const messages: MessageView[] = []
  for (const project of liveProjects) {
    try {
      messages.push(
        ...(await taskMessages((q) => client.tasks.list(q), {
          channel: project.boardChannel,
          label: [],
          state: "blocked",
        }))
      )
    } catch (error) {
      console.error(`listPendingApprovals: couldn't read tasks in ${project.boardChannel}`, error)
    }
  }

  const held = messages.filter(
    (message) =>
      taskIssueId(message) !== null &&
      message.task!.state === "blocked" &&
      message.task!.blocked?.kind === TASK_APPROVAL_KIND
  )
  if (held.length === 0) return { items: [], nextCursor: null }

  const issueIds = [...new Set(held.map((message) => taskIssueId(message)!))]
  const rows = await deps.db
    .select({ issue: issues, project: projects })
    .from(issues)
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(inArray(issues.id, issueIds))
  const byId = new Map(rows.map((row) => [row.issue.id, row]))

  // An issue archived (or deleted) after the board read isn't worth showing.
  const live = held.filter((message) => {
    const row = byId.get(taskIssueId(message)!)
    return row !== undefined && row.issue.archivedAt === null && row.project.archivedAt === null
  })
  const tasks = await toTasks(deps.db, live)
  const items = tasks
    .map((task) => {
      const row = byId.get(task.issueId)!
      return {
        task,
        issue: {
          id: row.issue.id,
          key: issueKey(row.project.key, row.issue.number),
          title: row.issue.title,
          projectId: row.project.id,
          projectKey: row.project.key,
        },
      }
    })
    // Ties broken by id only so pages are stable; ids are opaque, not an order.
    .sort(
      (a, b) =>
        Date.parse(a.task.createdAt) - Date.parse(b.task.createdAt) ||
        (a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0)
    )

  const limit = query.limit ?? 50
  const offset = decodeCursor(query.cursor)
  return {
    items: items.slice(offset, offset + limit),
    nextCursor: items.length > offset + limit ? encodeCursor(offset + limit) : null,
  }
}

/** Board reads and writes as board's own code (`board:client`): for system work only. */
export function systemBoard(team: Board) {
  return {
    async listTasks(query: TasksQuery): Promise<TasksPage> {
      const search = new URLSearchParams()
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue
        for (const v of Array.isArray(value) ? value : [value]) search.append(key, String(v))
      }
      const response = await team.request(`/tasks?${search}`)
      if (!response.ok) throw new ApiError("board_error", `board answered ${response.status} listing tasks`)
      return (await response.json()) as TasksPage
    },
    async reply(id: string, input: { text: string; labels?: Record<string, string>; key?: string }) {
      return team.reply(id, { text: input.text, labels: input.labels, id: input.key })
    },
  }
}
export type SystemBoard = ReturnType<typeof systemBoard>

// ── operations ──────────────────────────────────────────────────────────────

/**
 * The issue a board task belongs to, or null when the message isn't a task of
 * an issue. An issue's own root never is, even if board was told to make its
 * thread a task.
 */
export function taskIssueId(message: MessageView): string | null {
  const issueId = message.labels[TASK_ISSUE_LABEL]
  if (!message.task || message.re !== null || !issueId || !UUID.test(issueId)) return null
  if (message.labels["bord.kind"] === "issue") return null
  return issueId
}

/** A task the caller may read, with its issue. 404 for anything that isn't one of our tasks. */
async function loadTask(deps: Deps, actor: Actor, gw: BoardActorClient, ref: string) {
  if (!/^[0-9]{1,30}$/.test(ref)) throw notFound(`task ${ref}`)
  const thread = await gw.thread(ref, { limit: 1 })
  const message = thread.message
  const issueId = taskIssueId(message)
  if (message.id !== ref || !issueId) throw notFound(`task ${ref}`)
  const issue = await findIssueContext(deps.db, actor, issueId)
  if (issue.channel !== message.channel) throw notFound(`task ${ref}`)
  return { message, issue }
}

export async function getTask(deps: Deps, actor: Actor, ref: string): Promise<Task> {
  const gw = deps.board.gateway.as(actor)
  const { message } = await loadTask(deps, actor, gw, ref)
  return (await toTasks(deps.db, [message]))[0]!
}

export async function listTasks(
  deps: Deps,
  actor: Actor,
  issueRef: string,
  query: ParsedQuery<"listTasks">
) {
  const issue = await findIssueContext(deps.db, actor, issueRef)
  const gw = deps.board.gateway.as(actor)
  const messages = await issueTaskMessages((q) => gw.tasks.list(q), issue)
  let tasks = await toTasks(deps.db, messages)
  if (query.state?.length) tasks = tasks.filter((t) => query.state!.includes(t.state))
  const limit = query.limit ?? 50
  const offset = decodeCursor(query.cursor)
  return {
    items: tasks.slice(offset, offset + limit),
    nextCursor: tasks.length > offset + limit ? encodeCursor(offset + limit) : null,
  }
}

function boardLabels(labels: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const label of labels) {
    const at = label.indexOf("=")
    const key = label.slice(0, at)
    if (RESERVED_LABEL.test(key)) throw badRequest(`label ${key}: keys under bord. and board. are reserved`)
    out[key] = label.slice(at + 1)
  }
  return out
}

export async function createTask(
  deps: Deps,
  actor: Actor,
  issueRef: string,
  body: ParsedBody<"createTask">
): Promise<CreatedTask> {
  const issue = await findIssueContext(deps.db, actor, issueRef)
  if (issue.archived) throw new ApiError("conflict", `${issue.key} is archived`)
  const gw = deps.board.gateway.as(actor)
  const labels = boardLabels(body.labels)

  if (body.needs.length) {
    const ours = new Set((await issueTaskMessages((q) => gw.tasks.list(q), issue)).map((m) => m.id))
    const foreign = body.needs.filter((id) => !ours.has(id))
    if (foreign.length) throw badRequest(`needs: not tasks of ${issue.key}: ${foreign.join(", ")}`)
  }

  // The approval gate: an agent's task is created, then held for a person.
  const gated = actor.kind === "agent" && issue.requireAgentTaskApproval
  const claim = body.claim && !gated
  const created = await gw.tasks.create({
    channel: issue.channel,
    text: body.text,
    labels: { ...labels, "bord.kind": "task", [TASK_ISSUE_LABEL]: issue.id, "bord.key": issue.key },
    needs: body.needs,
    ...(body.assignedTo ? { for: body.assignedTo } : {}),
    ...(claim ? { claim: true, ...(body.lease ? { lease: body.lease } : {}) } : {}),
  })
  let message = created.task
  let boardEvent = claim ? "task.claimed" : "task.created"
  if (gated) {
    try {
      message = await gw.tasks.block(message.id, {
        kind: TASK_APPROVAL_KIND,
        reason: `${issue.key} requires a person to approve tasks agents create`,
      })
      boardEvent = "task.blocked"
    } catch (error) {
      // Don't leave an unapproved task claimable.
      await deps.board.gateway
        .as(actor)
        .tasks.cancel(message.id, { reason: "couldn't hold it for approval" })
        .catch(() => {})
      throw error
    }
  }

  await afterTaskChange(
    deps,
    actor,
    issue,
    message,
    boardEvent,
    { claimed: claim },
    gated ? "awaiting_approval" : undefined
  )
  const [task] = await toTasks(deps.db, [message])
  return {
    task: task!,
    claim: created.claim
      ? { epoch: created.claim.epoch, token: created.claim.token, until: created.claim.until }
      : null,
  }
}

/** Runs a board task operation as the caller, then records it and re-derives the issue. */
async function operate(
  deps: Deps,
  actor: Actor,
  ref: string,
  op: (
    gw: BoardActorClient,
    loaded: { message: MessageView; issue: IssueContext }
  ) => Promise<{ message: MessageView; boardEvent: string; trigger?: DerivedTrigger; note?: string } | null>
): Promise<{ message: MessageView; issue: IssueContext }> {
  const gw = deps.board.gateway.as(actor)
  const loaded = await loadTask(deps, actor, gw, ref)
  const done = await op(gw, loaded)
  if (!done) return loaded
  await afterTaskChange(deps, actor, loaded.issue, done.message, done.boardEvent, done.trigger ?? {}, done.note)
  return { message: done.message, issue: loaded.issue }
}

async function one(deps: Deps, message: MessageView): Promise<Task> {
  return (await toTasks(deps.db, [message]))[0]!
}

export async function claimTask(
  deps: Deps,
  actor: Actor,
  ref: string,
  body: ParsedBody<"claimTask">
): Promise<ClaimedTask> {
  let claim: { epoch: number; token: string; until: string } | undefined
  const { message } = await operate(deps, actor, ref, async (gw) => {
    const out = await gw.tasks.claim(ref, body.lease ? { lease: body.lease } : {})
    claim = out.claim
    return { message: out.task, boardEvent: "task.claimed", trigger: { claimed: true } }
  })
  return { task: await one(deps, message), epoch: claim!.epoch, token: claim!.token, until: claim!.until }
}

export async function renewTask(
  deps: Deps,
  actor: Actor,
  ref: string,
  body: ParsedBody<"renewTask">
): Promise<RenewedTask> {
  const gw = deps.board.gateway.as(actor)
  await loadTask(deps, actor, gw, ref)
  // A renewal is bookkeeping: no event, nothing to derive.
  const out = await gw.tasks.renew(ref, body)
  return { task: await one(deps, out.task), until: out.until }
}

export async function releaseTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"releaseTask">) {
  const { message } = await operate(deps, actor, ref, async (gw) => ({
    message: await gw.tasks.release(ref, body),
    boardEvent: "task.released",
  }))
  return one(deps, message)
}

export async function completeTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"completeTask">) {
  const { message } = await operate(deps, actor, ref, async (gw) => ({
    message: await gw.tasks.complete(ref, body),
    boardEvent: "task.completed",
    trigger: { completed: true },
  }))
  return one(deps, message)
}

export async function failTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"failTask">) {
  const { message } = await operate(deps, actor, ref, async (gw) => ({
    message: await gw.tasks.fail(ref, body),
    boardEvent: "task.failed",
  }))
  return one(deps, message)
}

export async function blockTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"blockTask">) {
  const { message } = await operate(deps, actor, ref, async (gw) => ({
    message: await gw.tasks.block(ref, {
      kind: TASK_QUESTION_KIND,
      reason: body.question,
      ...(body.epoch !== undefined ? { epoch: body.epoch } : {}),
      ...(body.token !== undefined ? { token: body.token } : {}),
    }),
    boardEvent: "task.blocked",
  }))
  return one(deps, message)
}

export async function unblockTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"unblockTask">) {
  const { message } = await operate(deps, actor, ref, async (gw, { message }) => {
    const task = message.task!
    if (task.state === "blocked" && task.blocked?.kind === TASK_APPROVAL_KIND && actor.kind === "agent") {
      throw forbidden("agents can't release a task held for approval: a person approves it")
    }
    if (body.answer) await gw.reply(ref, { text: body.answer })
    if (task.state !== "blocked") return null
    return { message: await gw.tasks.unblock(ref), boardEvent: "task.unblocked" }
  })
  return one(deps, message)
}

export async function cancelTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"cancelTask">) {
  if (actor.kind === "agent") throw forbidden("agents can't cancel tasks: ask a person")
  const { message } = await operate(deps, actor, ref, async (gw) => ({
    message: await gw.tasks.cancel(ref, body),
    boardEvent: "task.canceled",
  }))
  return one(deps, message)
}

export async function approveTask(deps: Deps, actor: Actor, ref: string) {
  const { message } = await operate(deps, actor, ref, async (gw, { message }) => {
    const task = message.task!
    if (task.state !== "blocked" || task.blocked?.kind !== TASK_APPROVAL_KIND) {
      throw new ApiError("conflict", `task ${ref} isn't awaiting approval`)
    }
    return { message: await gw.tasks.unblock(ref), boardEvent: "task.unblocked", note: "approved" }
  })
  return one(deps, message)
}

/** Appends `task.changed`, then re-derives the issue's state from its tasks. */
async function afterTaskChange(
  deps: Deps,
  actor: Actor,
  issue: IssueContext,
  message: MessageView,
  boardEvent: string,
  trigger: DerivedTrigger,
  note?: string
) {
  await recordEvent(deps.db, {
    type: "task.changed",
    actor,
    projectId: issue.projectId,
    issueId: issue.id,
    messageId: message.id,
    data: {
      taskId: message.id,
      taskState: effectiveState(message),
      boardEvent,
      boardVersion: message.version,
      ...(note ? { note } : {}),
    },
  })
  await applyDerivedState({ db: deps.db, board: systemBoard(deps.board.team) }, issue.id, trigger)
}

function encodeCursor(offset: number) {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url")
}

function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0
  try {
    const { o } = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { o: unknown }
    if (typeof o === "number" && Number.isInteger(o) && o >= 0) return o
  } catch {}
  throw badRequest("invalid cursor")
}
