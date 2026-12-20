/**
 * Native task lifecycle.
 *
 * A task belongs to an issue. Every mutation locks the issue row first (then
 * the task row), changes the task and its dependency edges, writes the event
 * log entry and immutable activity history, and re-derives the issue state in
 * one transaction. Concurrent changes for an issue therefore see a consistent
 * dependency graph, and a failed derivation can't leave task and issue state
 * out of step.
 *
 * Claims are leases: the database clock decides expiry, every new claim
 * increments `epoch` and writes a fresh secret token (stored only as a SHA-256
 * hash), and every claim-bound mutation must present the current epoch and
 * token while the lease hasn't run out. An expired claim is reclaimable at
 * once, even if the worker never swept it.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import {
  type ActorRef,
  BORD_SYSTEM_ACTOR,
  type BordEventData,
  type ClaimedTask,
  type CreatedTask,
  DEFAULT_LEASE_SECONDS,
  issueKey,
  type ParsedBody,
  type ParsedQuery,
  type RenewedTask,
  type Task,
  type TaskCounts,
  type TaskState,
  TASK_APPROVAL_KIND,
  TASK_QUESTION_KIND,
} from "@bord/contracts"
import {
  type Db,
  type IssueRow,
  issueTaskCounts,
  issues,
  projects,
  type TaskRow,
  taskDependencies,
  tasks,
  type Tx,
} from "@bord/db"
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { ApiError, badRequest, forbidden, notFound } from "../http/errors.ts"
import { actorRefOf } from "./actors.ts"
import { insertMessage, firstLine, resolveMentions } from "./comments.ts"
import { applyDerivedStateIn, databaseNow, type DerivedTrigger, recordEvent } from "./derived-state.ts"
import { reserveCreate } from "./create-requests.ts"
import { addHistory } from "./history.ts"
import { findIssue } from "./issues.ts"
import { decodeCursorRecord, isTimestampText } from "./page-cursor.ts"
import { findProject } from "./projects.ts"

const TASK_ID = /^[0-9]{1,30}$/

/** Board-era label keys we own: never user labels. */
const RESERVED_LABEL = /^(bord|board)\./

type Deps = { db: Db }

export async function findIssueContext(db: Db, actor: Actor | null, ref: string) {
  const { issue, key } = await findIssue(db, actor, ref)
  return { id: issue.id, projectId: issue.projectId, key, archived: !!issue.archivedAt }
}

// ── views ───────────────────────────────────────────────────────────────────

/** A claimed row whose lease ran out is claimable: clients see it as `ready`. */
export function effectiveState(task: Pick<TaskRow, "state" | "claimUntil">, now = Date.now()): TaskState {
  if (task.state === "claimed" && task.claimUntil && task.claimUntil.getTime() <= now) return "ready"
  return task.state
}

function boardActorIdOf(ref: ActorRef | null | undefined): string | null {
  if (!ref) return null
  return ref.kind === "system" ? ref.name : ref.boardActorId
}

function userLabels(labels: string[]): string[] {
  const out: Record<string, string> = {}
  for (const label of labels) {
    const at = label.indexOf("=")
    if (at < 0) continue
    const key = label.slice(0, at)
    if (RESERVED_LABEL.test(key)) throw badRequest(`label ${key}: keys under bord. and board. are reserved`)
    out[key] = label.slice(at + 1)
  }
  return Object.entries(out).map(([key, value]) => `${key}=${value}`)
}

export function toTask(row: TaskRow, needs: string[] = [], now = Date.now()): Task {
  const state = effectiveState(row, now)
  const claimView =
    state === "claimed" && row.claimActor && row.claimUntil
      ? {
          actor: boardActorIdOf(row.claimActor) ?? "",
          claimedBy: row.claimActor,
          until: row.claimUntil.toISOString(),
        }
      : null
  const lastActor = row.lastActor ?? row.claimActor ?? row.createdBy ?? null
  const lastActorAt =
    row.lastActorAt?.toISOString() ??
    (lastActor ? row.createdAt.toISOString() : null)
  return {
    id: row.id,
    issueId: row.issueId,
    text: row.text,
    state,
    labels: row.labels ?? [],
    createdBy: row.createdBy ?? null,
    lastActor,
    lastActorAt,
    assignedTo: row.assignedTo ?? null,
    needs,
    claim: claimView,
    blocked: row.state === "blocked" ? { kind: row.blockedKind ?? null, reason: row.blockedReason ?? "" } : null,
    result: row.result ?? null,
    reason: row.reason ?? null,
    awaitingApproval: row.state === "blocked" && row.blockedKind === TASK_APPROVAL_KIND,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

async function needsByTask(db: Db | Tx, taskIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>()
  if (taskIds.length === 0) return out
  const rows = await db
    .select({ taskId: taskDependencies.taskId, needsId: taskDependencies.needsId })
    .from(taskDependencies)
    .where(sql`${taskDependencies.taskId} = any(${sql.param(taskIds)}::text[])`)
    .orderBy(asc(taskDependencies.taskId), asc(taskDependencies.position), sql`${taskDependencies.needsId}::numeric`)
  for (const row of rows) {
    const list = out.get(row.taskId) ?? []
    list.push(row.needsId)
    out.set(row.taskId, list)
  }
  return out
}

async function taskViews(db: Db | Tx, rows: TaskRow[], now: Date): Promise<Task[]> {
  if (rows.length === 0) return []
  const needs = await needsByTask(
    db,
    rows.map((row) => row.id)
  )
  const nowMs = now.getTime()
  return rows.map((row) => toTask(row, needs.get(row.id) ?? [], nowMs))
}

async function oneTaskView(db: Db | Tx, row: TaskRow, now: Date): Promise<Task> {
  const [view] = await taskViews(db, [row], now)
  return view!
}

// ── reads ───────────────────────────────────────────────────────────────────

async function loadAccessTask(db: Db, actor: Actor, ref: string) {
  if (!TASK_ID.test(ref)) throw notFound(`task ${ref}`)
  const [task] = await db.select().from(tasks).where(eq(tasks.id, ref))
  if (!task) throw notFound(`task ${ref}`)
  const issue = await findIssueContext(db, actor, task.issueId)
  return { task, issue }
}

export async function getTask(deps: Deps, actor: Actor, ref: string): Promise<Task> {
  const { task } = await loadAccessTask(deps.db, actor, ref)
  const now = await databaseNow(deps.db)
  return oneTaskView(deps.db, task, now)
}

export async function listTasks(deps: Deps, actor: Actor, issueRef: string, query: ParsedQuery<"listTasks">) {
  const issue = await findIssueContext(deps.db, actor, issueRef)
  const now = await databaseNow(deps.db)
  const limit = query.limit ?? 50
  const cursor = decodeTaskCursor(query.cursor, { kind: "tasks", issueId: issue.id })
  const state = sql`case when ${tasks.state} = 'claimed' and ${tasks.claimUntil} <= ${now.toISOString()}::timestamptz
    then 'ready' else ${tasks.state} end`
  const rows = await deps.db
    .select({ task: tasks, createdAtText: sql<string>`${tasks.createdAt}::text` })
    .from(tasks)
    .where(
      and(
        eq(tasks.issueId, issue.id),
        query.state?.length ? inArray(state, query.state) : undefined,
        cursor
          ? sql`(${tasks.createdAt}, ${tasks.id}::numeric) > (${cursor.createdAt}::timestamptz, ${cursor.taskId}::numeric)`
          : undefined
      )
    )
    .orderBy(asc(tasks.createdAt), sql`${tasks.id}::numeric`)
    .limit(limit + 1)
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    items: await taskViews(
      deps.db,
      page.map((row) => row.task),
      now
    ),
    nextCursor:
      rows.length > limit && last
        ? encodeTaskCursor({ kind: "tasks", issueId: issue.id }, last.createdAtText, last.task.id)
        : null,
  }
}

/** Every task of the given issues, oldest first: used by Pulse and other issue lists. */
export async function listTasksForIssues(db: Db | Tx, issueIds: string[]): Promise<Task[]> {
  const ids = [...new Set(issueIds)]
  if (ids.length === 0) return []
  const now = await databaseNow(db)
  const rows = await db
    .select()
    .from(tasks)
    .where(sql`${tasks.issueId} = any(${sql.param(ids)}::uuid[])`)
    .orderBy(asc(tasks.createdAt), sql`${tasks.id}::numeric`)
  return taskViews(db, rows, now)
}

/** Task progress per issue, computed from native task rows. */
export async function taskCountsForIssues(db: Db | Tx, issueIds: string[]): Promise<Map<string, TaskCounts>> {
  const ids = [...new Set(issueIds)]
  const out = new Map<string, TaskCounts>()
  for (const id of ids) out.set(id, { total: 0, completed: 0, blocked: 0, awaitingApproval: 0 })
  if (ids.length === 0) return out
  const rows = await db
    .select()
    .from(issueTaskCounts)
    .where(sql`${issueTaskCounts.issueId} = any(${sql.param(ids)}::uuid[])`)
  for (const row of rows) {
    out.set(row.issueId, {
      total:
        row.ready +
        row.claimed +
        row.waiting +
        row.failed +
        row.blocked +
        row.completed,
      completed: row.completed,
      blocked: row.blocked,
      awaitingApproval: row.approvals,
    })
  }
  return out
}

/** Tasks held by the approval gate, oldest first, across live projects. */
export async function listPendingApprovals(deps: Deps, actor: Actor, query: ParsedQuery<"listApprovals">) {
  const scope = query.project
    ? (await findProject(deps.db, actor, query.project)).id
    : actor.kind === "agent"
      ? actor.projectScope
      : null
  const limit = query.limit ?? 50
  const cursor = decodeTaskCursor(query.cursor, { kind: "approvals", projectId: scope })
  const now = await databaseNow(deps.db)
  const rows = await deps.db
    .select({
      task: tasks,
      issue: { id: issues.id, number: issues.number, title: issues.title },
      project: { id: projects.id, key: projects.key },
      createdAtText: sql<string>`${tasks.createdAt}::text`,
    })
    .from(tasks)
    .innerJoin(issues, eq(tasks.issueId, issues.id))
    .innerJoin(projects, eq(issues.projectId, projects.id))
    .where(
      and(
        scope ? eq(projects.id, scope) : undefined,
        eq(tasks.state, "blocked"),
        eq(tasks.blockedKind, TASK_APPROVAL_KIND),
        isNull(issues.archivedAt),
        isNull(projects.archivedAt),
        cursor
          ? sql`(${tasks.createdAt}, ${tasks.id}::numeric) > (${cursor.createdAt}::timestamptz, ${cursor.taskId}::numeric)`
          : undefined
      )
    )
    .orderBy(asc(tasks.createdAt), sql`${tasks.id}::numeric`)
    .limit(limit + 1)

  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const views = await taskViews(
    deps.db,
    page.map((row) => row.task),
    now
  )
  const items = page.map((row, index) => ({
    task: views[index]!,
    issue: {
      id: row.issue.id,
      key: issueKey(row.project.key, row.issue.number),
      title: row.issue.title,
      projectId: row.project.id,
      projectKey: row.project.key,
    },
  }))

  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? encodeTaskCursor({ kind: "approvals", projectId: scope }, last.createdAtText, last.task.id)
        : null,
  }
}

// ── task mutation building blocks ───────────────────────────────────────────

type MutationContext = {
  tx: Tx
  issue: IssueRow
  task: TaskRow
  now: Date
}

/**
 * Runs a task mutation in one transaction, locking the issue first (the
 * per-issue serialization point) and then the task row.
 */
async function withTaskLock<T>(
  deps: Deps,
  actor: Actor,
  ref: string,
  work: (ctx: MutationContext) => Promise<T>
): Promise<T> {
  const access = await loadAccessTask(deps.db, actor, ref)
  return deps.db.transaction(async (tx) => {
    const [issue] = await tx.select().from(issues).where(eq(issues.id, access.task.issueId)).for("update")
    if (!issue) throw notFound(`task ${ref}`)
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, ref)).for("update")
    if (!task) throw notFound(`task ${ref}`)
    const now = await databaseNow(tx)
    return work({ tx, issue, task, now })
  })
}

async function validateNeeds(
  tx: Tx,
  issue: Pick<IssueRow, "id">,
  issueKeyText: string,
  raw: string[]
): Promise<{ needs: string[]; allCompleted: boolean }> {
  const needs = [...new Set(raw)]
  if (needs.length === 0) return { needs, allCompleted: true }
  const rows = await tx
    .select({ id: tasks.id, state: tasks.state })
    .from(tasks)
    .where(and(eq(tasks.issueId, issue.id), inArray(tasks.id, needs)))
  const byId = new Map(rows.map((row) => [row.id, row.state]))
  const missing = needs.filter((id) => !byId.has(id))
  if (missing.length > 0) {
    throw badRequest(`needs: not tasks of ${issueKeyText}: ${missing.join(", ")}`)
  }
  const canceled = needs.filter((id) => byId.get(id) === "canceled")
  if (canceled.length > 0) {
    throw badRequest(`needs: canceled tasks can never complete: ${canceled.join(", ")}`)
  }
  return { needs, allCompleted: needs.every((id) => byId.get(id) === "completed") }
}

async function dependenciesMet(tx: Tx, taskId: string): Promise<boolean> {
  const rows = await tx
    .select({ state: tasks.state })
    .from(taskDependencies)
    .innerJoin(tasks, eq(taskDependencies.needsId, tasks.id))
    .where(eq(taskDependencies.taskId, taskId))
  return rows.every((row) => row.state === "completed")
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex")
}

function verifyToken(token: string, hash: string | null): boolean {
  if (!hash) return false
  const got = Buffer.from(hashToken(token), "hex")
  const want = Buffer.from(hash, "hex")
  return got.length === want.length && timingSafeEqual(got, want)
}

function claimLost(ref: string, why = "the claim no longer holds"): never {
  throw new ApiError("conflict", `task ${ref}: ${why}`)
}

function sameActor(a: ActorRef | null | undefined, b: ActorRef | null | undefined): boolean {
  if (!a || !b || a.kind !== b.kind) return false
  switch (a.kind) {
    case "user":
      return b.kind === "user" && a.userId === b.userId
    case "agent":
      return (
        b.kind === "agent" &&
        a.agentKeyId === b.agentKeyId &&
        a.agentName === b.agentName &&
        a.ownerUserId === b.ownerUserId
      )
    case "system":
      return b.kind === "system" && a.name === b.name
  }
}

function assertClaim(task: TaskRow, proof: { epoch?: number; token?: string }, actor: Actor, now: Date, ref: string) {
  if (task.state !== "claimed" || !task.claimActor || !task.claimUntil || !task.tokenHash) {
    claimLost(ref)
  }
  if (proof.epoch === undefined || proof.token === undefined) claimLost(ref)
  if (task.epoch !== proof.epoch || !verifyToken(proof.token, task.tokenHash!)) claimLost(ref)
  if (!sameActor(task.claimActor, actorRefOf(actor))) claimLost(ref)
  if (task.claimUntil!.getTime() <= now.getTime()) claimLost(ref)
}

async function claimLocked(
  tx: Tx,
  task: TaskRow,
  actor: Actor,
  leaseSeconds: number | undefined,
  now: Date
): Promise<{ task: TaskRow; claim: { epoch: number; token: string; until: string } }> {
  const state = effectiveState(task, now.getTime())
  if (state === "claimed") throw new ApiError("conflict", `task ${task.id} is already claimed`)
  if (state === "blocked") throw new ApiError("conflict", `task ${task.id} is blocked`)
  if (state === "waiting") throw new ApiError("conflict", `task ${task.id} is waiting for its dependencies`)
  if (state === "completed" || state === "failed" || state === "canceled") {
    throw new ApiError("conflict", `task ${task.id} is ${state}`)
  }
  const ref = actorRefOf(actor)
  const boardActor = boardActorIdOf(ref)
  if (task.assignedTo !== null && task.assignedTo !== boardActor) {
    throw new ApiError("conflict", `task ${task.id} is assigned to another actor`)
  }
  if (!(await dependenciesMet(tx, task.id))) {
    throw new ApiError("conflict", `task ${task.id} is waiting for its dependencies`)
  }
  const token = randomBytes(24).toString("base64url")
  const until = new Date(now.getTime() + (leaseSeconds ?? DEFAULT_LEASE_SECONDS) * 1000)
  const epoch = task.epoch + 1
  const [updated] = await tx
    .update(tasks)
    .set({
      state: "claimed",
      epoch,
      claimActor: ref,
      lastActor: ref,
      lastActorAt: now,
      claimUntil: until,
      tokenHash: hashToken(token),
      blockedKind: null,
      blockedReason: null,
      updatedAt: now,
    })
    .where(eq(tasks.id, task.id))
    .returning()
  return { task: updated!, claim: { epoch, token, until: until.toISOString() } }
}

async function addTaskHistory(
  tx: Tx,
  issue: IssueRow,
  task: TaskRow,
  event: string,
  state: TaskState | null,
  detail: string | null,
  actor: ActorRef | null
) {
  await addHistory(tx, issue.projectId, issue.id, {
    kind: "task_event",
    actor,
    task: { id: task.id, title: firstLine(task.text) },
    event,
    state,
    detail,
  })
}

async function recordTaskChange(
  tx: Tx,
  projectId: string,
  issueId: string,
  actor: Actor | null,
  event: string,
  task: TaskRow,
  state: TaskState,
  extra: BordEventData = {}
) {
  await recordEvent(tx, {
    type: "task.changed",
    actor,
    projectId,
    issueId,
    messageId: task.id,
    data: {
      taskId: task.id,
      taskState: state,
      boardEvent: event,
      ...extra,
    },
  })
}

async function recordReply(tx: Tx, issue: IssueRow, actor: Actor, messageId: string, mentions: string[] = []) {
  await recordEvent(tx, {
    type: "comment.created",
    actor,
    projectId: issue.projectId,
    issueId: issue.id,
    messageId,
    data: { mentions },
  })
}

async function releaseDependents(tx: Tx, issue: IssueRow, completedTaskId: string, now: Date) {
  const edges = await tx
    .select({ taskId: taskDependencies.taskId })
    .from(taskDependencies)
    .where(eq(taskDependencies.needsId, completedTaskId))
  const candidateIds = [...new Set(edges.map((edge) => edge.taskId))]
  if (candidateIds.length === 0) return

  const rows = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.issueId, issue.id), inArray(tasks.id, candidateIds), eq(tasks.state, "waiting")))
    .orderBy(asc(tasks.createdAt), sql`${tasks.id}::numeric`)
  if (rows.length === 0) return

  const deps = await tx
    .select({ taskId: taskDependencies.taskId, state: tasks.state })
    .from(taskDependencies)
    .innerJoin(tasks, eq(taskDependencies.needsId, tasks.id))
    .where(
      inArray(
        taskDependencies.taskId,
        rows.map((row) => row.id)
      )
    )
  const statesByTask = new Map<string, TaskState[]>()
  for (const dep of deps) {
    const states = statesByTask.get(dep.taskId) ?? []
    states.push(dep.state)
    statesByTask.set(dep.taskId, states)
  }

  for (const row of rows) {
    const states = statesByTask.get(row.id) ?? []
    if (!states.every((state) => state === "completed")) continue
    const [updated] = await tx
      .update(tasks)
      .set({ state: "ready", updatedAt: now })
      .where(eq(tasks.id, row.id))
      .returning()
    if (!updated) continue
    await addTaskHistory(tx, issue, updated, "task.ready", "ready", null, BORD_SYSTEM_ACTOR)
    await recordTaskChange(tx, issue.projectId, issue.id, null, "task.ready", updated, "ready")
  }
}

async function derive(tx: Tx, issueId: string, trigger: DerivedTrigger): Promise<void> {
  await applyDerivedStateIn(tx, issueId, trigger)
}

// ── operations ──────────────────────────────────────────────────────────────

export async function createTask(
  deps: Deps,
  actor: Actor,
  issueRef: string,
  body: ParsedBody<"createTask">,
  requestKey?: string
): Promise<CreatedTask> {
  const issue = await findIssueContext(deps.db, actor, issueRef)
  if (issue.archived) throw new ApiError("conflict", `${issue.key} is archived`)
  const labels = userLabels(body.labels)

  return deps.db.transaction(async (tx) => {
    const reservation = await reserveCreate(tx, actor, "task", issue.id, body, requestKey)
    if (reservation?.replay) {
      const [row] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.id, reservation.id), eq(tasks.issueId, issue.id)))
      if (!row) throw notFound("task")
      return { task: await oneTaskView(tx, row, await databaseNow(tx)), claim: null }
    }
    const [project] = await tx
      .select({
        id: projects.id,
        archivedAt: projects.archivedAt,
        requireAgentTaskApproval: projects.requireAgentTaskApproval,
      })
      .from(projects)
      .where(eq(projects.id, issue.projectId))
      .for("share")
    if (!project) throw notFound(`issue ${issueRef}`)
    const [locked] = await tx.select().from(issues).where(eq(issues.id, issue.id)).for("update")
    if (!locked) throw notFound(`issue ${issueRef}`)
    if (project.archivedAt || locked.archivedAt) throw new ApiError("conflict", `${issue.key} is archived`)
    const now = await databaseNow(tx)

    const { needs, allCompleted } = await validateNeeds(tx, locked, issue.key, body.needs)
    const gated = actor.kind === "agent" && project.requireAgentTaskApproval
    const initial: TaskState = gated ? "blocked" : allCompleted ? "ready" : "waiting"
    const ref = actorRefOf(actor)

    const [inserted] = await tx
      .insert(tasks)
      .values({
        id: reservation?.id,
        issueId: issue.id,
        text: body.text,
        state: initial,
        labels,
        createdBy: ref,
        lastActor: ref,
        lastActorAt: now,
        assignedTo: body.assignedTo ?? null,
        epoch: 0,
        ...(gated
          ? {
              blockedKind: TASK_APPROVAL_KIND,
              blockedReason: `${issue.key} requires a person to approve tasks agents create`,
            }
          : {}),
        createdAt: now,
        updatedAt: now,
      })
      .returning()
    let task = inserted!
    if (needs.length > 0) {
      await tx
        .insert(taskDependencies)
        .values(needs.map((needsId, position) => ({ taskId: task.id, needsId, position })))
    }

    await addTaskHistory(tx, locked, task, "task.created", task.state, null, ref)

    if (gated) {
      await recordTaskChange(tx, locked.projectId, locked.id, actor, "task.blocked", task, task.state, {
        note: "awaiting_approval",
      })
      await derive(tx, locked.id, {})
      return { task: await oneTaskView(tx, task, now), claim: null }
    }

    await recordTaskChange(tx, locked.projectId, locked.id, actor, "task.created", task, task.state)

    let claim: { epoch: number; token: string; until: string } | null = null
    if (body.claim && task.state === "ready") {
      const outcome = await claimLocked(tx, task, actor, body.lease, now)
      task = outcome.task
      claim = outcome.claim
      await addTaskHistory(tx, locked, task, "task.claimed", "claimed", null, ref)
      await recordTaskChange(tx, locked.projectId, locked.id, actor, "task.claimed", task, "claimed")
    }
    await derive(tx, locked.id, { claimed: claim !== null })
    return { task: await oneTaskView(tx, task, now), claim }
  })
}

export async function claimTask(
  deps: Deps,
  actor: Actor,
  ref: string,
  body: ParsedBody<"claimTask">
): Promise<ClaimedTask> {
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    const outcome = await claimLocked(tx, task, actor, body.lease, now)
    const actorRefValue = actorRefOf(actor)
    await addTaskHistory(tx, issue, outcome.task, "task.claimed", "claimed", null, actorRefValue)
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.claimed", outcome.task, "claimed")
    await derive(tx, issue.id, { claimed: true })
    return {
      task: await oneTaskView(tx, outcome.task, now),
      epoch: outcome.claim.epoch,
      token: outcome.claim.token,
      until: outcome.claim.until,
    }
  })
}

export async function renewTask(
  deps: Deps,
  actor: Actor,
  ref: string,
  body: ParsedBody<"renewTask">
): Promise<RenewedTask> {
  return withTaskLock(deps, actor, ref, async ({ tx, task, now }) => {
    assertClaim(task, body, actor, now, ref)
    const until = new Date(now.getTime() + (body.lease ?? DEFAULT_LEASE_SECONDS) * 1000)
    const [updated] = await tx
      .update(tasks)
      .set({
        claimUntil: until,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    // A renewal is bookkeeping: no event or history entry.
    return { task: await oneTaskView(tx, updated!, now), until: until.toISOString() }
  })
}

export async function releaseTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"releaseTask">) {
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    assertClaim(task, body, actor, now, ref)
    const [updated] = await tx
      .update(tasks)
      .set({
        state: "ready",
        claimActor: null,
        claimUntil: null,
        tokenHash: null,
        blockedKind: null,
        blockedReason: null,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    await addTaskHistory(tx, issue, updated!, "task.released", "ready", null, actorRefOf(actor))
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.released", updated!, "ready")
    await derive(tx, issue.id, {})
    return oneTaskView(tx, updated!, now)
  })
}

export async function completeTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"completeTask">) {
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    assertClaim(task, body, actor, now, ref)
    const [updated] = await tx
      .update(tasks)
      .set({
        state: "completed",
        result: body.result,
        reason: null,
        claimActor: null,
        claimUntil: null,
        tokenHash: null,
        blockedKind: null,
        blockedReason: null,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    await addTaskHistory(tx, issue, updated!, "task.completed", "completed", body.result, actorRefOf(actor))
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.completed", updated!, "completed")
    await releaseDependents(tx, issue, task.id, now)
    await derive(tx, issue.id, { completed: true })
    return oneTaskView(tx, updated!, now)
  })
}

export async function failTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"failTask">) {
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    assertClaim(task, body, actor, now, ref)
    const [updated] = await tx
      .update(tasks)
      .set({
        state: "failed",
        reason: body.reason,
        result: null,
        claimActor: null,
        claimUntil: null,
        tokenHash: null,
        blockedKind: null,
        blockedReason: null,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    await addTaskHistory(tx, issue, updated!, "task.failed", "failed", body.reason, actorRefOf(actor))
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.failed", updated!, "failed")
    await derive(tx, issue.id, {})
    return oneTaskView(tx, updated!, now)
  })
}

export async function blockTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"blockTask">) {
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    if (task.state === "claimed" || body.token !== undefined || body.epoch !== undefined)
      assertClaim(task, body, actor, now, ref)
    else if (task.state === "completed" || task.state === "failed" || task.state === "canceled") {
      throw new ApiError("conflict", `task ${ref} is ${task.state}`)
    } else if (task.state === "blocked") {
      throw new ApiError("conflict", `task ${ref} is already blocked`)
    }
    const [updated] = await tx
      .update(tasks)
      .set({
        state: "blocked",
        blockedKind: TASK_QUESTION_KIND,
        blockedReason: body.question,
        claimActor: null,
        claimUntil: null,
        tokenHash: null,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    await addTaskHistory(tx, issue, updated!, "task.blocked", "blocked", body.question, actorRefOf(actor))
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.blocked", updated!, "blocked", {
      note: `a task asks: ${body.question}`,
    })
    await derive(tx, issue.id, {})
    return oneTaskView(tx, updated!, now)
  })
}

async function unblockLocked(
  tx: Tx,
  issue: IssueRow,
  task: TaskRow,
  actor: Actor,
  now: Date,
  event: string,
  detail: string | null,
  extra: BordEventData = {}
): Promise<TaskRow> {
  const nextState: TaskState = (await dependenciesMet(tx, task.id)) ? "ready" : "waiting"
  const [updated] = await tx
    .update(tasks)
    .set({
      state: nextState,
      claimActor: null,
      claimUntil: null,
      tokenHash: null,
      blockedKind: null,
      blockedReason: null,
      lastActor: actorRefOf(actor),
      lastActorAt: now,
      updatedAt: now,
    })
    .where(eq(tasks.id, task.id))
    .returning()
  await addTaskHistory(tx, issue, updated!, event, nextState, detail, actorRefOf(actor))
  await recordTaskChange(tx, issue.projectId, issue.id, actor, event, updated!, nextState, extra)
  await derive(tx, issue.id, {})
  return updated!
}

export async function unblockTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"unblockTask">) {
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    if (task.state === "blocked" && task.blockedKind === TASK_APPROVAL_KIND && actor.kind === "agent") {
      throw forbidden("agents can't release a task held for approval: a person approves it")
    }
    if (task.state !== "blocked") return oneTaskView(tx, task, now)
    if (body.answer) {
      const reply = await insertMessage(tx, actor, issue.projectId, issue.id, body.answer, {
        id: task.id,
        title: firstLine(task.text),
      })
      await recordReply(tx, issue, actor, reply.id, await resolveMentions(tx, reply.body))
    }
    const updated = await unblockLocked(tx, issue, task, actor, now, "task.unblocked", null)
    return oneTaskView(tx, updated, now)
  })
}

export async function cancelTask(deps: Deps, actor: Actor, ref: string, body: ParsedBody<"cancelTask">) {
  if (actor.kind === "agent") throw forbidden("agents can't cancel tasks: ask a person")
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    if (task.state === "completed") throw new ApiError("conflict", `task ${ref} is already completed`)
    if (task.state === "canceled") return oneTaskView(tx, task, now)
    const [updated] = await tx
      .update(tasks)
      .set({
        state: "canceled",
        reason: body.reason,
        claimActor: null,
        claimUntil: null,
        tokenHash: null,
        blockedKind: null,
        blockedReason: null,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    await addTaskHistory(tx, issue, updated!, "task.canceled", "canceled", body.reason, actorRefOf(actor))
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.canceled", updated!, "canceled")
    await derive(tx, issue.id, {})
    return oneTaskView(tx, updated!, now)
  })
}

export async function reopenTask(
  deps: Deps,
  actor: Actor,
  ref: string,
  input: { guidance?: string } = {}
): Promise<Task> {
  if (actor.kind === "agent") throw forbidden("agents can't reopen tasks: ask a person")
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    if (task.state !== "failed") {
      throw new ApiError("conflict", `task ${ref} isn't failed`)
    }
    if (input.guidance) {
      const reply = await insertMessage(tx, actor, issue.projectId, issue.id, input.guidance, {
        id: task.id,
        title: firstLine(task.text),
      })
      await recordReply(tx, issue, actor, reply.id, await resolveMentions(tx, reply.body))
    }
    const nextState: TaskState = (await dependenciesMet(tx, task.id)) ? "ready" : "waiting"
    const [updated] = await tx
      .update(tasks)
      .set({
        state: nextState,
        result: null,
        reason: null,
        claimActor: null,
        claimUntil: null,
        tokenHash: null,
        blockedKind: null,
        blockedReason: null,
        lastActor: actorRefOf(actor),
        lastActorAt: now,
        updatedAt: now,
      })
      .where(eq(tasks.id, task.id))
      .returning()
    await addTaskHistory(tx, issue, updated!, "task.reopened", nextState, null, actorRefOf(actor))
    await recordTaskChange(tx, issue.projectId, issue.id, actor, "task.reopened", updated!, nextState)
    await derive(tx, issue.id, {})
    return oneTaskView(tx, updated!, now)
  })
}

export async function approveTask(deps: Deps, actor: Actor, ref: string) {
  if (actor.kind === "agent") throw forbidden("agents can't approve tasks: a person approves it")
  return withTaskLock(deps, actor, ref, async ({ tx, issue, task, now }) => {
    if (task.state !== "blocked" || task.blockedKind !== TASK_APPROVAL_KIND) {
      throw new ApiError("conflict", `task ${ref} isn't awaiting approval`)
    }
    const updated = await unblockLocked(tx, issue, task, actor, now, "task.unblocked", "approved", { note: "approved" })
    return oneTaskView(tx, updated, now)
  })
}

/**
 * Expires lapsed claims in the background. Returns how many rows changed.
 * A task claimed by a lapsed lease is claimable without this sweep; the sweep
 * persists `ready`, writes the expiry event/history and re-derives the issue.
 * Issues locked by a concurrent API request are skipped until the next pass;
 * candidates are claimed with SKIP LOCKED so workers don't pile up.
 */
export async function expireLeases(db: Db): Promise<number> {
  const candidates = await db
    .select({ id: tasks.id, issueId: tasks.issueId })
    .from(tasks)
    .where(and(eq(tasks.state, "claimed"), sql`${tasks.claimUntil} <= now()`))
    .orderBy(asc(tasks.claimUntil), sql`${tasks.id}::numeric`)
    .limit(500)

  let expired = 0
  for (const candidate of candidates) {
    const handled = await db.transaction(async (tx) => {
      const [issue] = await tx
        .select()
        .from(issues)
        .where(eq(issues.id, candidate.issueId))
        .for("update", { skipLocked: true })
      if (!issue) return false
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, candidate.id)).for("update")
      if (!task || task.state !== "claimed" || !task.claimUntil) return false
      const now = await databaseNow(tx)
      if (task.claimUntil.getTime() > now.getTime()) return false
      const claimUntil = task.claimUntil.toISOString()
      const claimActor = task.claimActor
      const [updated] = await tx
        .update(tasks)
        .set({
          state: "ready",
          claimActor: null,
          claimUntil: null,
          tokenHash: null,
          blockedKind: null,
          blockedReason: null,
          updatedAt: now,
        })
        .where(eq(tasks.id, task.id))
        .returning()
      const note = `the claim by ${boardActorIdOf(claimActor) ?? "an unknown actor"} ran out at ${claimUntil}`
      await addTaskHistory(tx, issue, updated!, "task.expired", "ready", null, BORD_SYSTEM_ACTOR)
      await recordTaskChange(tx, issue.projectId, issue.id, null, "lease.lapsed", updated!, "ready", {
        note,
      })
      await derive(tx, issue.id, {})
      return true
    })
    if (handled) expired++
  }
  return expired
}

// ── small helpers ───────────────────────────────────────────────────────────

type TaskCursorScope = { kind: "tasks"; issueId: string } | { kind: "approvals"; projectId: string | null }
type TaskCursor = { createdAt: string; taskId: string }

function encodeTaskCursor(scope: TaskCursorScope, createdAt: string, taskId: string) {
  const payload =
    scope.kind === "tasks"
      ? { v: 2, k: "tasks", issueId: scope.issueId, createdAt, taskId }
      : { v: 2, k: "approvals", projectId: scope.projectId, createdAt, taskId }
  return Buffer.from(JSON.stringify(payload)).toString("base64url")
}

function decodeTaskCursor(cursor: string | undefined, scope: TaskCursorScope): TaskCursor | undefined {
  if (!cursor) return undefined
  const record = decodeCursorRecord(cursor)
  const keys = scope.kind === "tasks" ? ["v", "k", "issueId", "createdAt", "taskId"] : ["v", "k", "projectId", "createdAt", "taskId"]
  if (
    Object.keys(record).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(record, key)) ||
    record.v !== 2 ||
    record.k !== scope.kind ||
    (scope.kind === "tasks" ? record.issueId !== scope.issueId : record.projectId !== scope.projectId) ||
    !isTimestampText(record.createdAt) ||
    typeof record.taskId !== "string" ||
    !TASK_ID.test(record.taskId)
  ) {
    throw badRequest("invalid cursor")
  }
  return { createdAt: record.createdAt, taskId: record.taskId }
}
