/**
 * One-time importer for a snapshot exported from @vercel/board 0.64.0.
 *
 * The exporter in tools/board-export is deliberately outside the workspace and
 * is never needed at runtime. This module consumes its JSON snapshot and
 * writes native bord.messages / tasks / task_dependencies / attachments /
 * activity rows in a single PostgreSQL transaction. Re-running the same
 * snapshot is idempotent by source ID.
 *
 * Historical imports do not write bord.event_log, inbox_items or
 * webhook_deliveries: imported history is readable, but is never delivered
 * again to SSE clients, inboxes or webhooks.
 */
import { createHash } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import {
  BORD_SYSTEM_ACTOR,
  boardActorId,
  parseBoardActorId,
  ActivityEntry,
  type ActorRef,
  type FieldChange,
  type TaskState,
} from "@bord/contracts"
import { eq, inArray, sql } from "drizzle-orm"
import { createDb, type Db, type Tx } from "./client.ts"
import {
  activity as activityTable,
  attachments as attachmentsTable,
  eventLog as eventLogTable,
  issues as issuesTable,
  messages as messagesTable,
  projects as projectsTable,
  taskDependencies as taskDependenciesTable,
  tasks as tasksTable,
  users as usersTable,
  workerCursors as workerCursorsTable,
} from "./schema.ts"

export const BOARD_SNAPSHOT_FORMAT = "bord-board-export"
export const BOARD_SNAPSHOT_VERSION = 1

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STORED_MENTION = /@\[([^\]\s]+)\]/g
const TASK_ISSUE_LABEL = "bord.issue"
const TASK_STATE_VALUES = new Set<TaskState>([
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
])

/** Task events that form timeline/activity history, and the state each leaves when not on the message. */
const TASK_EVENTS: Record<string, { state?: TaskState }> = {
  "task.created": {},
  "task.assigned": {},
  "task.needs_changed": {},
  "task.ready": { state: "ready" },
  "task.claimed": { state: "claimed" },
  "task.released": { state: "ready" },
  "task.expired": { state: "ready" },
  "task.completed": { state: "completed" },
  "task.failed": { state: "failed" },
  "task.blocked": {},
  "task.unblocked": {},
  "task.canceled": { state: "canceled" },
  "task.reopened": { state: "ready" },
}

export type BoardAuthorJson = {
  actor: string
  principal?: string
  profile?: string | null
}

export type BoardAttachmentJson = {
  id: string
  name: string
  type: string
  size: number
  /** Optional override; Board's Postgres backend uses `board/attachments/<id>`. */
  objectKey?: string
}

export type BoardTaskJson = {
  state: string
  owner?: string
  by?: string
  for?: string | null
  needs?: string[]
  epoch?: number
  claim?: { actor: string; until: string } | null
  blocked?: { kind?: string | null; reason: string } | null
  result?: string | null
  reason?: string | null
}

export type BoardMessageJson = {
  id: string
  channel: string
  text: string
  re: string | null
  replyTo?: string | null
  labels?: Record<string, string>
  by?: BoardAuthorJson
  author?: {
    kind?: string
    handle?: string
    name?: string
    via?: { name: string } | null
    platform?: string
    person?: string
  } | null
  createdAt: string
  editedAt?: string | null
  deleted?: boolean
  attachments?: BoardAttachmentJson[]
  task?: BoardTaskJson
  version?: number
}

export type BoardEventJson = {
  cursor: string
  type: string
  createdAt: string
  payload?: Record<string, unknown>
  message?: BoardMessageJson
  actor?: { id?: string } | null
}

export type BoardThreadSummaryJson = {
  message: BoardMessageJson
  replies: number
  last: BoardMessageJson | null
}

export type BoardExportChecks = {
  warnings?: string[]
  [key: string]: unknown
}

export type BoardSnapshot = {
  format?: string
  version?: number
  exportedAt?: string
  cursor?: string | null
  source?: { package?: string; version?: string } | Record<string, unknown>
  channels?: unknown[]
  events: BoardEventJson[]
  messages: BoardMessageJson[]
  tasks?: Array<BoardThreadSummaryJson | BoardMessageJson>
  threads?: unknown[]
  schedules?: unknown[]
  actors?: unknown[]
  checks?: BoardExportChecks
}

export type ImportWarning = {
  code: string
  message: string
  sourceId?: string
  channel?: string
}

export type ImportResult = {
  dryRun: boolean
  alreadyImported?: boolean
  cursor: string | null
  counts: {
    tasks: number
    taskDependencies: number
    messages: number
    attachments: number
    activity: number
    activityKinds: Record<string, number>
    deletedMessages: number
    deletedIssues: number
    orphanRoots: number
    schedules: number
    pendingSchedules: number
    legacyCursorUpdated: boolean
  }
  warnings: ImportWarning[]
}

export type ImportOptions = {
  dryRun?: boolean
}

type ProjectInfo = { id: string; key: string; boardChannel: string }
type UserInfo = { id: string; username: string; displayName: string }
type ExistingIssue = {
  id: string
  key: string
  title: string
  projectId: string
  exists: true
  boardThreadId: string | null
  number: number
}
type IssueInfo = ExistingIssue | { id: string; key: string; title: null; projectId: string; exists: false }
type Msg = {
  id: string
  channel: string
  text: string
  re: string | null
  replyTo: string | null
  labels: Record<string, string>
  byActor: string | null
  author: { name?: string; via?: { name: string } | null } | null
  createdAt: string
  editedAt: string | null
  deleted: boolean
  attachments: BoardAttachmentJson[]
  task: BoardTaskJson | null
}
type Ev = {
  cursor: string
  type: string
  createdAt: string
  payload: Record<string, unknown>
  message?: Msg
  actor?: { id?: string } | null
}
type RootMeta = {
  issueId?: string
  issueKey?: string
  kindIssue?: boolean
  kindTask?: boolean
  text?: string
  deleted?: boolean
}

class DryRunRollback extends Error {
  constructor() {
    super("dry run rollback")
  }
}

function assertSnapshot(value: unknown): asserts value is BoardSnapshot {
  if (!value || typeof value !== "object") throw new Error("board snapshot must be a JSON object")
  const snapshot = value as Partial<BoardSnapshot>
  if (snapshot.format !== BOARD_SNAPSHOT_FORMAT) {
    throw new Error(`unsupported snapshot format: ${String(snapshot.format)}`)
  }
  if (snapshot.version !== BOARD_SNAPSHOT_VERSION) {
    throw new Error(`unsupported snapshot version: ${String(snapshot.version)}`)
  }
  if (!snapshot.source || snapshot.source.version !== "0.64.0" || snapshot.source.package !== "@vercel/board") {
    throw new Error("Expected a pinned 0.64.0 export")
  }
  if (!Array.isArray(snapshot.events)) throw new Error("board snapshot must contain an events array")
  if (!Array.isArray(snapshot.messages)) throw new Error("board snapshot must contain a messages array")
  if (snapshot.tasks !== undefined && !Array.isArray(snapshot.tasks)) {
    throw new Error("board snapshot tasks must be an array when present")
  }
}

function compareIds(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    try {
      const x = BigInt(a)
      const y = BigInt(b)
      return x < y ? -1 : x > y ? 1 : 0
    } catch {
      // fall through to lexical
    }
  }
  return a < b ? -1 : a > b ? 1 : 0
}

function iso(value: unknown, fallback?: string): string {
  if (typeof value === "string") {
    const parsed = new Date(value)
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString()
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (fallback !== undefined) return fallback
  throw new Error(`invalid timestamp in snapshot: ${String(value)}`)
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0]!.trim()
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

function normMsg(raw: unknown): Msg | null {
  if (!raw || typeof raw !== "object") return null
  const value = raw as Record<string, unknown>
  if (value.id === undefined || value.id === null) return null
  const labels = stringRecord(value.labels)
  const attachments: BoardAttachmentJson[] = []
  if (Array.isArray(value.attachments)) {
    for (const item of value.attachments) {
      if (!item || typeof item !== "object") continue
      const att = item as Record<string, unknown>
      if (att.id === undefined || att.id === null) continue
      attachments.push({
        id: String(att.id),
        name: typeof att.name === "string" ? att.name : "",
        type: typeof att.type === "string" ? att.type : "application/octet-stream",
        size: typeof att.size === "number" ? att.size : Number(att.size ?? 0),
        ...(typeof att.objectKey === "string" ? { objectKey: att.objectKey } : {}),
      })
    }
  }
  let task: BoardTaskJson | null = null
  if (value.task && typeof value.task === "object") {
    const rawTask = value.task as Record<string, unknown>
    const claim =
      rawTask.claim && typeof rawTask.claim === "object"
        ? {
            actor: String((rawTask.claim as Record<string, unknown>).actor ?? ""),
            until: iso((rawTask.claim as Record<string, unknown>).until),
          }
        : null
    const blocked =
      rawTask.blocked && typeof rawTask.blocked === "object"
        ? {
            kind:
              (rawTask.blocked as Record<string, unknown>).kind === null ||
              (rawTask.blocked as Record<string, unknown>).kind === undefined
                ? null
                : String((rawTask.blocked as Record<string, unknown>).kind),
            reason: String((rawTask.blocked as Record<string, unknown>).reason ?? ""),
          }
        : null
    task = {
      state: typeof rawTask.state === "string" ? rawTask.state : "",
      owner: typeof rawTask.owner === "string" ? rawTask.owner : undefined,
      by: typeof rawTask.by === "string" ? rawTask.by : undefined,
      for: rawTask.for === null || rawTask.for === undefined ? null : String(rawTask.for),
      needs: Array.isArray(rawTask.needs) ? rawTask.needs.map(String) : [],
      epoch: typeof rawTask.epoch === "number" ? rawTask.epoch : 0,
      claim,
      blocked,
      result: rawTask.result === null || rawTask.result === undefined ? null : String(rawTask.result),
      reason: rawTask.reason === null || rawTask.reason === undefined ? null : String(rawTask.reason),
    }
  }
  let author: Msg["author"] = null
  if (value.author && typeof value.author === "object") {
    const rawAuthor = value.author as Record<string, unknown>
    author = {
      name: typeof rawAuthor.name === "string" ? rawAuthor.name : undefined,
      via:
        rawAuthor.via &&
        typeof rawAuthor.via === "object" &&
        typeof (rawAuthor.via as Record<string, unknown>).name === "string"
          ? { name: (rawAuthor.via as Record<string, unknown>).name as string }
          : null,
    }
  }
  const by = value.by && typeof value.by === "object" ? (value.by as Record<string, unknown>) : null
  return {
    id: String(value.id),
    channel: typeof value.channel === "string" ? value.channel : "",
    text: typeof value.text === "string" ? value.text : "",
    re: value.re === null || value.re === undefined ? null : String(value.re),
    replyTo: value.replyTo === null || value.replyTo === undefined ? null : String(value.replyTo),
    labels,
    byActor: by && typeof by.actor === "string" ? by.actor : null,
    author,
    createdAt: iso(value.createdAt, new Date(0).toISOString()),
    editedAt: value.editedAt === null || value.editedAt === undefined ? null : iso(value.editedAt),
    deleted: value.deleted === true,
    attachments,
    task,
  }
}

function normEvents(rawEvents: BoardEventJson[]): Ev[] {
  const byCursor = new Map<string, Ev>()
  for (const raw of rawEvents) {
    if (!raw || typeof raw !== "object") continue
    const value = raw as unknown as Record<string, unknown>
    if (value.cursor === undefined || value.cursor === null) continue
    const cursor = String(value.cursor)
    const type = typeof value.type === "string" ? value.type : ""
    if (!type) continue
    const msg = normMsg(value.message)
    const ev: Ev = {
      cursor,
      type,
      createdAt: iso(value.createdAt, new Date(0).toISOString()),
      payload: value.payload && typeof value.payload === "object" ? (value.payload as Record<string, unknown>) : {},
      ...(msg ? { message: msg } : {}),
      actor: value.actor && typeof value.actor === "object" ? (value.actor as { id?: string }) : null,
    }
    const existing = byCursor.get(cursor)
    if (!existing || (!existing.message && ev.message)) byCursor.set(cursor, ev)
  }
  return [...byCursor.values()].sort((a, b) => compareIds(a.cursor, b.cursor))
}

function taskEventsFor(events: Ev[]): Map<string, Ev[]> {
  const out = new Map<string, Ev[]>()
  for (const event of events) {
    if (!(event.type in TASK_EVENTS)) continue
    const msg = event.message
    if (!msg) continue
    const payloadId = event.payload.id
    const id = msg.id ?? (typeof payloadId === "string" ? payloadId : undefined)
    if (!id) continue
    const list = out.get(id) ?? []
    list.push(event)
    out.set(id, list)
  }
  return out
}

function eventActorId(event: Ev): string | null {
  const payload = event.payload
  const by = payload.by
  if (by && typeof by === "object") {
    const actor = (by as Record<string, unknown>).actor
    if (typeof actor === "string") return actor
  }
  return event.actor?.id ?? null
}

function fieldChanges(data: unknown): FieldChange[] {
  if (!data || typeof data !== "object") return []
  const changes = (data as { changes?: unknown }).changes
  if (!changes || typeof changes !== "object") return []
  return Object.entries(changes as Record<string, unknown>).map(([field, value]) => {
    const change = (value && typeof value === "object" ? value : {}) as {
      from?: unknown
      to?: unknown
    }
    return { field, from: change.from, to: change.to }
  })
}

function noteOf(data: unknown): string | null {
  if (!data || typeof data !== "object") return null
  const note = (data as { note?: unknown }).note
  return typeof note === "string" && note.trim() !== "" ? note : null
}

function parseDate(value: string): Date {
  return new Date(value)
}

/**
 * Import a snapshot atomically. All validation and writes happen in one
 * transaction; returning only happens after commit, or after rolling back a
 * dry run. Throws on invalid input or any write failure.
 */
export async function importBoardSnapshot(
  db: Db,
  snapshotInput: unknown,
  options: ImportOptions = {}
): Promise<ImportResult> {
  assertSnapshot(snapshotInput)
  const snapshot = snapshotInput
  const dryRun = options.dryRun === true
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        cursor: snapshot.cursor,
        events: snapshot.events,
        messages: snapshot.messages,
        tasks: snapshot.tasks,
        schedules: snapshot.schedules,
      })
    )
    .digest("hex")
  const warnings: ImportWarning[] = []
  let warningCount = 0
  const warn = (code: string, message: string, extra: { sourceId?: string; channel?: string } = {}) => {
    warningCount++
    if (warnings.length < 2000) warnings.push({ code, message, ...extra })
  }

  const counts: ImportResult["counts"] = {
    tasks: 0,
    taskDependencies: 0,
    messages: 0,
    attachments: 0,
    activity: 0,
    activityKinds: {},
    deletedMessages: 0,
    deletedIssues: 0,
    orphanRoots: 0,
    schedules: 0,
    pendingSchedules: 0,
    legacyCursorUpdated: false,
  }
  const cursor = snapshot.cursor === null || snapshot.cursor === undefined ? null : String(snapshot.cursor)
  const result: ImportResult = { dryRun, cursor, counts, warnings }

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(1651470948, 2)`)
      const [prior] = await tx.select().from(workerCursorsTable).where(eq(workerCursorsTable.name, "legacy-snapshot"))
      if (prior) {
        if (prior.position !== fingerprint) throw new Error("A different snapshot has already been imported")
        result.alreadyImported = true
        return
      }
      const [occupied] = await tx.execute(sql`select 1 where exists(select from bord.tasks)
        or exists(select from bord.messages) or exists(select from bord.activity)
        or exists(select from bord.attachments)`)
      if (occupied) throw new Error("Refusing to overwrite native collaboration data")
      if (!snapshot.messages.length || !snapshot.events.length)
        throw new Error("Empty export cannot complete an upgrade")
      await importInTransaction(tx, snapshot, cursor, counts, warn, dryRun)
      if (!dryRun && counts.pendingSchedules) throw new Error("Drain pending schedules before importing")
      await tx.insert(workerCursorsTable).values({ name: "legacy-snapshot", position: fingerprint })
      result.counts.legacyCursorUpdated = await updateLegacyCursor(tx)
      if (dryRun) throw new DryRunRollback()
    })
  } catch (error) {
    if (!(dryRun && error instanceof DryRunRollback)) throw error
  }
  if (warningCount > warnings.length) {
    warnings.push({
      code: "warnings_truncated",
      message: `${warningCount - warnings.length} additional warnings were omitted`,
    })
  }
  return result
}

async function updateLegacyCursor(tx: Tx): Promise<boolean> {
  const rows = await tx
    .update(workerCursorsTable)
    .set({ position: "1" })
    .where(eq(workerCursorsTable.name, "legacy-import"))
    .returning({ name: workerCursorsTable.name })
  return rows.length > 0
}

async function importInTransaction(
  tx: Tx,
  snapshot: BoardSnapshot,
  cursor: string | null,
  counts: ImportResult["counts"],
  warn: (code: string, message: string, extra?: { sourceId?: string; channel?: string }) => void,
  dryRun: boolean
): Promise<void> {
  let maxId = 0n
  const noteNumeric = (value: string | null | undefined) => {
    if (!value) return
    if (!/^[0-9]{1,19}$/.test(value) || BigInt(value) >= 9223372036854775807n)
      throw new Error("Invalid source position")
    const parsed = BigInt(value)
    if (parsed > maxId) maxId = parsed
  }

  // ── Load the destination's existing rows ──────────────────────────────────
  const projectRows = await tx
    .select({
      id: projectsTable.id,
      key: projectsTable.key,
      boardChannel: projectsTable.boardChannel,
    })
    .from(projectsTable)
  const projectByChannel = new Map<string, ProjectInfo>()
  const projectById = new Map<string, ProjectInfo>()
  for (const project of projectRows) {
    projectByChannel.set(project.boardChannel, project)
    projectById.set(project.id, project)
  }

  const userRows = await tx
    .select({
      id: usersTable.id,
      username: usersTable.username,
      displayName: usersTable.displayName,
    })
    .from(usersTable)
  const userById = new Map<string, UserInfo>(userRows.map((user) => [user.id, user]))

  const issueRows = await tx
    .select({
      id: issuesTable.id,
      projectId: issuesTable.projectId,
      number: issuesTable.number,
      title: issuesTable.title,
      boardThreadId: issuesTable.boardThreadId,
      projectKey: projectsTable.key,
    })
    .from(issuesTable)
    .innerJoin(projectsTable, eq(issuesTable.projectId, projectsTable.id))
  const issuesById = new Map<string, ExistingIssue>()
  const issueByThreadId = new Map<string, ExistingIssue>()
  for (const row of issueRows) {
    const issue: ExistingIssue = {
      id: row.id,
      key: `${row.projectKey}-${row.number}`,
      title: row.title,
      projectId: row.projectId,
      exists: true,
      boardThreadId: row.boardThreadId,
      number: row.number,
    }
    issuesById.set(issue.id, issue)
    if (issue.boardThreadId) issueByThreadId.set(issue.boardThreadId, issue)
  }

  const oldDiffRows = await tx
    .select({
      issueId: eventLogTable.issueId,
      messageId: eventLogTable.messageId,
      data: eventLogTable.data,
    })
    .from(eventLogTable)
    .where(inArray(eventLogTable.type, ["issue.updated", "issue.archived", "issue.deleted"]))
  const diffByIssueMessage = new Map<string, unknown>()
  const diffKey = (issueId: string, messageId: string) => `${issueId}\u0000${messageId}`
  for (const row of oldDiffRows) {
    if (!row.messageId || !row.issueId) continue
    diffByIssueMessage.set(diffKey(row.issueId, row.messageId), row.data)
  }

  for (const id of issueByThreadId.keys()) noteNumeric(id)
  if (cursor) noteNumeric(cursor)

  // ── Normalize snapshot messages and events ────────────────────────────────
  const currentById = new Map<string, Msg>()
  for (const raw of snapshot.messages) {
    const message = normMsg(raw)
    if (!message || !message.id || currentById.has(message.id)) throw new Error("Invalid or duplicate snapshot message")
    currentById.set(message.id, message)
    noteNumeric(message.id)
  }
  const events = normEvents(snapshot.events)
  if (events.length !== snapshot.events.length) throw new Error("Invalid or duplicate events")
  const posted = new Set<string>()
  for (const event of events) {
    noteNumeric(event.cursor)
    if (!event.message) continue
    const msg = event.message
    noteNumeric(msg.id)
    if (event.type === "message.posted") posted.add(msg.id)
    // Deleted messages can disappear from the channel listing. Do not let an
    // earlier message.posted payload bring them back into public activity.
    if (msg.deleted || event.type === "message.deleted") {
      currentById.set(msg.id, { ...msg, deleted: true, text: "", task: null, attachments: [] })
    }
  }
  for (const [id, msg] of currentById) {
    if (!msg.deleted && !posted.has(id)) throw new Error(`Missing creation history for message ${id}`)
  }
  for (const [id, issue] of issueByThreadId) {
    const root = currentById.get(id)
    if (!root || projectByChannel.get(root.channel)?.id !== issue.projectId)
      throw new Error(`Missing or mismatched source root for ${issue.key}`)
  }
  // On an in-place upgrade, verify the cutover against actual materialized
  // versions in the pinned backend. A stale or truncated snapshot must fail.
  const versions = new Map(snapshot.messages.map((m) => [String(m.id), String(m.version)]))
  for (const schema of ["bord", "public"]) {
    const [source] = await tx.execute(sql`select to_regclass(${schema + ".board_messages"}) as name`)
    if (!source?.name) continue
    const rows = await tx.execute<{ id: string; channel: string; deleted: boolean; version: string }>(sql`
      select id::text as id, channel, deleted, data::jsonb->>'version' as version
      from ${sql.identifier(schema)}.board_messages`)
    for (const row of rows) {
      const msg = currentById.get(row.id)
      if (
        !msg ||
        msg.deleted !== row.deleted ||
        msg.channel !== row.channel ||
        (!msg.deleted && versions.get(row.id) !== row.version)
      ) {
        throw new Error(`Snapshot differs from the source at message ${row.id}. Stop writers and export again.`)
      }
    }
  }

  // Task roots come from the current task summary list and from current messages.
  const taskRoots = new Map<string, Msg>()
  for (const item of snapshot.tasks ?? []) {
    if (!item || typeof item !== "object") continue
    const maybeSummary = item as { message?: unknown }
    const root = normMsg(maybeSummary.message ?? item)
    if (!root?.task || !currentById.has(root.id)) throw new Error("Invalid or missing task root")
    taskRoots.set(root.id, root)
  }
  for (const message of currentById.values()) {
    if (message.task) taskRoots.set(message.id, currentById.get(message.id) ?? message)
  }
  for (const id of taskRoots.keys()) noteNumeric(id)
  const taskIds = new Set(taskRoots.keys())
  const taskCreatedIds = new Set<string>()
  for (const event of events) {
    if (event.type === "task.created" && event.message) {
      taskCreatedIds.add(event.message.id)
      taskIds.add(event.message.id)
    }
  }

  // Root metadata: keep labels/relations from before a tombstone wiped them.
  const rootMeta = new Map<string, RootMeta>()
  const metaFor = (id: string) => {
    let meta = rootMeta.get(id)
    if (!meta) {
      meta = {}
      rootMeta.set(id, meta)
    }
    return meta
  }
  const applyRootLabels = (meta: RootMeta, message: Msg) => {
    const labels = message.labels
    if (Object.keys(labels).length > 0) {
      if (labels[TASK_ISSUE_LABEL]) meta.issueId = labels[TASK_ISSUE_LABEL]
      if (labels["bord.key"]) meta.issueKey = labels["bord.key"]
      if (labels["bord.kind"] === "issue") meta.kindIssue = true
      if (labels["bord.kind"] === "task") meta.kindTask = true
    }
  }
  for (const message of currentById.values()) {
    if (message.re !== null) continue
    const meta = metaFor(message.id)
    applyRootLabels(meta, message)
    if (message.task) meta.kindTask = true
    meta.deleted = message.deleted
    if (!message.deleted) meta.text = message.text
  }
  for (const event of events) {
    const message = event.message
    if (!message) continue
    if (event.type === "task.created") {
      metaFor(message.id).kindTask = true
    }
    if (message.re !== null) continue
    const meta = metaFor(message.id)
    applyRootLabels(meta, message)
    if (message.task) meta.kindTask = true
    if (!message.deleted) {
      meta.text = message.text
      meta.deleted = false
    } else {
      meta.deleted = true
    }
  }

  // ── Actor, display and mention resolution ─────────────────────────────────
  const resolveActorId = (raw: string | null | undefined): ActorRef | null => {
    if (!raw) return null
    const parsed = parseBoardActorId(raw)
    if (!parsed) return null
    const user = userById.get(parsed.userId)
    if (!user) return null
    if (parsed.agentName) {
      return {
        kind: "agent",
        agentKeyId: null,
        agentName: parsed.agentName,
        ownerUserId: user.id,
        ownerUsername: user.username,
        displayName: `${parsed.agentName} via ${user.username}`,
        boardActorId: boardActorId(user.id, parsed.agentName),
      }
    }
    return {
      kind: "user",
      userId: user.id,
      username: user.username,
      displayName: user.displayName,
      boardActorId: boardActorId(user.id),
    }
  }
  const who = (raw: string | null | undefined): ActorRef | null => {
    if (!raw || raw.startsWith("board:")) return BORD_SYSTEM_ACTOR
    return resolveActorId(raw)
  }
  const authorDisplay = (message: Msg, ref: ActorRef | null): string => {
    if (ref) return ref.displayName
    if (message.author) {
      const name = message.author.name ?? message.byActor ?? "unknown"
      if (message.author.via?.name) return `${name} via ${message.author.via.name}`
      return name
    }
    return message.byActor ?? "unknown"
  }
  const renderText = (text: string): string =>
    text.replace(STORED_MENTION, (whole, id: string) => {
      const ref = resolveActorId(id)
      if (!ref) return whole
      if (ref.kind === "user") return `@${ref.username}`
      if (ref.kind === "agent") return `@${ref.ownerUsername}/${ref.agentName}`
      return `@${ref.name}`
    })
  // ── Project / issue mapping ───────────────────────────────────────────────
  const projectOf = (channel: string): ProjectInfo | null => projectByChannel.get(channel) ?? null

  const deletedIssue = (
    issueId: string | undefined,
    key: string | undefined,
    project: ProjectInfo
  ): IssueInfo | null => {
    if (!issueId || !UUID_RE.test(issueId)) return null
    const existing = issuesById.get(issueId)
    if (existing) return existing.projectId === project.id ? existing : null
    if (!key || !key.startsWith(`${project.key}-`)) return null
    return { id: issueId, key, title: null, projectId: project.id, exists: false }
  }

  const resolveRootIssue = (rootId: string, project: ProjectInfo): IssueInfo | null => {
    const byThread = issueByThreadId.get(rootId)
    if (byThread) return byThread.projectId === project.id ? byThread : null
    const meta = rootMeta.get(rootId)
    if (!meta?.issueId) return null
    return deletedIssue(meta.issueId, meta.issueKey, project)
  }

  const resolveMessageIssue = (message: Msg, rootId: string | null, project: ProjectInfo): IssueInfo | null => {
    const ownId = message.labels[TASK_ISSUE_LABEL]
    if (ownId) {
      const existing = issuesById.get(ownId)
      if (existing) return existing.projectId === project.id ? existing : null
      const key = message.labels["bord.key"] ?? (rootId ? rootMeta.get(rootId)?.issueKey : undefined)
      const deleted = deletedIssue(ownId, key, project)
      if (deleted) return deleted
    }
    if (rootId) return resolveRootIssue(rootId, project)
    return null
  }

  const resolveIssueThreadRoot = (rootId: string, project: ProjectInfo): IssueInfo | null => {
    const byThread = issueByThreadId.get(rootId)
    if (byThread) return byThread.projectId === project.id ? byThread : null
    const meta = rootMeta.get(rootId)
    if (!meta?.kindIssue || !meta.issueId) return null
    return deletedIssue(meta.issueId, meta.issueKey, project)
  }

  const resolveIssueCreated = (message: Msg, project: ProjectInfo): IssueInfo | null => {
    const meta = rootMeta.get(message.id)
    const byThread = issueByThreadId.get(message.id)
    if (byThread) return byThread.projectId === project.id ? byThread : null
    if (!meta?.issueId) return null
    const existing = issuesById.get(meta.issueId)
    if (existing) {
      if (existing.projectId !== project.id) return null
      return existing.boardThreadId === message.id ? existing : null
    }
    return deletedIssue(meta.issueId, meta.issueKey, project)
  }

  const taskIssueForRoot = (root: Msg, project: ProjectInfo): ExistingIssue | null => {
    if (root.labels["bord.kind"] === "issue") return null
    const meta = rootMeta.get(root.id)
    const issueId = root.labels[TASK_ISSUE_LABEL] ?? meta?.issueId
    if (!issueId || !UUID_RE.test(issueId)) return null
    const issue = issuesById.get(issueId)
    if (!issue || issue.projectId !== project.id) return null
    if (issue.boardThreadId && issue.boardThreadId === root.id) return null
    return issue
  }

  const rootTitle = (rootId: string): string => {
    const current = currentById.get(rootId)
    if (current) return current.deleted ? "" : current.text
    const meta = rootMeta.get(rootId)
    if (!meta || meta.deleted) return ""
    return meta.text ?? ""
  }

  const isTaskRootId = (rootId: string): boolean => {
    if (taskIds.has(rootId)) return true
    const meta = rootMeta.get(rootId)
    if (meta?.kindTask) return true
    return !!currentById.get(rootId)?.task
  }

  // ── Map tasks and dependencies ────────────────────────────────────────────
  const taskEvents = taskEventsFor(events)
  type TaskRecord = {
    id: string
    issueId: string
    text: string
    state: TaskState
    labels: string[]
    createdBy: ActorRef | null
    lastActor: ActorRef | null
    lastActorAt: Date
    assignedTo: string | null
    claimActor: ActorRef | null
    claimUntil: Date | null
    epoch: number
    tokenHash: string | null
    blockedKind: string | null
    blockedReason: string | null
    result: string | null
    reason: string | null
    createdAt: Date
    updatedAt: Date
  }
  const taskRecords = new Map<string, TaskRecord>()
  const taskNeeds = new Map<string, string[]>()

  const [clock] = await tx.execute<{ ms: string }>(sql`select extract(epoch from clock_timestamp())*1000 as ms`)
  const importTime = Number(clock!.ms)
  for (const [id, candidate] of taskRoots) {
    const root = currentById.get(id) ?? candidate
    const task = root.task ?? candidate.task
    if (!task || root.deleted) continue
    const project = projectOf(root.channel)
    if (!project) {
      counts.orphanRoots++
      warn("unmapped_task_channel", `task ${id} is in unknown channel ${JSON.stringify(root.channel)}`, {
        sourceId: id,
        channel: root.channel,
      })
      continue
    }
    const issue = taskIssueForRoot(root, project)
    if (!issue) {
      counts.orphanRoots++
      warn(
        "unmapped_task_issue",
        `task ${id} has no existing issue in project ${project.key} for its channel ${root.channel}`,
        { sourceId: id, channel: root.channel }
      )
      continue
    }
    if (!taskCreatedIds.has(id)) throw new Error(`Missing task creation history for ${id}`)
    if (!TASK_STATE_VALUES.has(task.state as TaskState)) throw new Error(`Unexpected state on task ${id}`)
    let state = task.state as TaskState
    if (state === "claimed") {
      if (!task.claim?.until || parseDate(task.claim.until).getTime() > importTime)
        throw new Error(`Drain active lease on task ${id} before import`)
      state = "ready"
    }
    const createdBy = resolveActorId(root.byActor) ?? resolveActorId(task.by) ?? resolveActorId(task.owner) ?? null
    const epoch = task.epoch ?? 0
    const eventList = taskEvents.get(id) ?? []
    const createdAt = parseDate(root.createdAt)
    let updatedAt = parseDate(
      root.editedAt && parseDate(root.editedAt) > parseDate(root.createdAt) ? root.editedAt : root.createdAt
    )
    let lastActor: ActorRef | null = null
    let lastActorAt: Date | null = null
    for (const event of eventList) {
      const at = parseDate(event.createdAt)
      if (at > updatedAt) updatedAt = at
      // Automatic dependency release (task.ready) and lease expiry
      // (task.expired) are bord's own actions; explicit task.released remains
      // attributable.
      if (event.type === "task.ready" || event.type === "task.expired") continue
      const rawActor = eventActorId(event)
      const ref = resolveActorId(rawActor)
      if (ref) {
        lastActor = ref
        lastActorAt = at
      }
    }
    lastActor ??= createdBy
    lastActorAt ??= createdAt

    const labels = Object.entries(root.labels)
      .filter(([key]) => !/^(bord|board)\./.test(key))
      .map(([key, value]) => `${key}=${value}`)

    taskRecords.set(id, {
      id,
      issueId: issue.id,
      text: root.text,
      state,
      labels,
      createdBy,
      lastActor,
      lastActorAt,
      assignedTo: task.for ?? null,
      claimActor: null,
      claimUntil: null,
      epoch,
      tokenHash: null,
      blockedKind: task.blocked?.kind ?? null,
      blockedReason: task.blocked?.reason ?? null,
      result: task.result ?? null,
      reason: task.reason ?? null,
      createdAt,
      updatedAt,
    })
    taskNeeds.set(id, task.needs ?? [])
  }

  const dependencyRows: Array<{ taskId: string; needsId: string; position: number }> = []
  for (const [taskId, needs] of taskNeeds) {
    const seen = new Set<string>()
    needs.forEach((needId, index) => {
      const target = String(needId)
      if (seen.has(target)) return
      if (target === taskId || taskRecords.get(target)?.issueId !== taskRecords.get(taskId)?.issueId)
        throw new Error(`Invalid dependency from ${taskId} to ${target}`)
      seen.add(target)
      dependencyRows.push({ taskId, needsId: target, position: index })
    })
  }

  const taskValues = [...taskRecords.values()]
  for (let i = 0; i < taskValues.length; i += 200) await tx.insert(tasksTable).values(taskValues.slice(i, i + 200))
  counts.tasks = taskValues.length
  if (dependencyRows.length > 0) {
    for (let i = 0; i < dependencyRows.length; i += 500) {
      await tx.insert(taskDependenciesTable).values(dependencyRows.slice(i, i + 500))
    }
    counts.taskDependencies = dependencyRows.length
  }

  // ── Map messages (comments, task replies, standalone channel data) ────────
  type MessageRecord = {
    id: string
    projectId: string
    issueId: string | null
    taskId: string | null
    parentId: string | null
    body: string
    author: ActorRef | null
    authorDisplay: string
    createdAt: Date
    editedAt: Date | null
    deleted: boolean
  }
  const messageRecords = new Map<string, MessageRecord>()
  const orderedMessages = [...currentById.values()].sort((a, b) => compareIds(a.id, b.id))

  for (const message of orderedMessages) {
    const project = projectOf(message.channel)
    if (!project) {
      warn(
        "unmapped_message_channel",
        `message ${message.id} is in unknown channel ${JSON.stringify(message.channel)}`,
        { sourceId: message.id, channel: message.channel }
      )
      continue
    }
    const id = message.id
    const isRoot = message.re === null
    const rootId = message.re
    const effectiveRootId = rootId ?? id
    const meta = rootMeta.get(effectiveRootId)

    const isIssueRoot =
      isRoot && (message.labels["bord.kind"] === "issue" || !!issueByThreadId.get(id) || !!meta?.kindIssue)
    const isTaskRoot =
      isRoot && (!!message.task || taskIds.has(id) || !!meta?.kindTask || message.labels["bord.kind"] === "task")

    if (isRoot) {
      const existingIssue = issueByThreadId.get(id)
      if (existingIssue && existingIssue.projectId === project.id) {
        // The issue row is the root's native representation.
        continue
      }
      if (isTaskRoot && taskRecords.has(id)) {
        // The task row is the task root's native representation.
        continue
      }
    } else {
      // Issue edit/audit event messages are represented in activity history, not comments.
      if (message.labels["bord.event"] !== undefined) continue
    }

    let issue: IssueInfo | null = null
    let taskId: string | null = null
    let parentId: string | null = null

    if (isRoot) {
      if (isTaskRoot) {
        // Orphan task root: its issue is gone (or task was skipped); keep its content.
        issue = resolveMessageIssue(message, null, project)
        taskId = id
        counts.orphanRoots++
        warn("orphan_task_root", `task root ${id} could not be imported into bord.tasks; kept as message`, {
          sourceId: id,
          channel: message.channel,
        })
      } else if (isIssueRoot) {
        const created = resolveIssueCreated(message, project)
        if (created && !created.exists) {
          counts.deletedIssues++
          warn("deleted_issue_root", `issue root ${id} belongs to deleted issue ${created.id}`, {
            sourceId: id,
            channel: message.channel,
          })
          issue = created
        } else if (!created) {
          counts.orphanRoots++
          warn("orphan_issue_root", `issue root ${id} has no matching native issue`, {
            sourceId: id,
            channel: message.channel,
          })
        }
      } else {
        // Standalone channel root (or an unrecognized root).
        issue = resolveMessageIssue(message, null, project)
      }
    } else {
      const rootTask = isTaskRootId(effectiveRootId)
      taskId = rootTask ? effectiveRootId : null
      issue = resolveMessageIssue(message, effectiveRootId, project)
      parentId = message.replyTo ?? rootId
    }

    if (message.deleted) counts.deletedMessages++

    messageRecords.set(id, {
      id,
      projectId: project.id,
      issueId: issue?.id ?? null,
      taskId,
      parentId,
      body: message.deleted ? "" : renderText(message.text),
      author: resolveActorId(message.byActor),
      authorDisplay: authorDisplay(message, resolveActorId(message.byActor)),
      createdAt: parseDate(message.createdAt),
      editedAt: message.editedAt ? parseDate(message.editedAt) : null,
      deleted: message.deleted,
    })
  }

  const messageValues = [...messageRecords.values()]
  for (let i = 0; i < messageValues.length; i += 200)
    await tx.insert(messagesTable).values(messageValues.slice(i, i + 200))
  counts.messages = messageValues.length

  // ── Attachments metadata (bytes stay in the existing blob store) ──────────
  const attachmentRows = new Map<
    string,
    {
      id: string
      messageId: string
      name: string
      contentType: string
      size: number
      objectKey: string
    }
  >()
  for (const message of orderedMessages) {
    if (message.deleted) continue
    for (const attachment of message.attachments) {
      const objectKey = `board/attachments/${attachment.id}`
      if (attachment.objectKey && attachment.objectKey !== objectKey)
        throw new Error("Unexpected attachment object key")
      if (attachmentRows.has(attachment.id)) throw new Error("Ambiguous file ownership")
      attachmentRows.set(attachment.id, {
        id: attachment.id,
        messageId: message.id,
        name: attachment.name,
        contentType: attachment.type || "application/octet-stream",
        size: attachment.size,
        objectKey,
      })
    }
  }
  const files = [...attachmentRows.values()]
  for (let i = 0; i < files.length; i += 200) await tx.insert(attachmentsTable).values(files.slice(i, i + 200))
  counts.attachments = files.length

  // ── Historical public activity ────────────────────────────────────────────
  type ActivityDraft = {
    entry: ActivityEntry
    projectId: string
    issueId: string | null
    taskId: string | null
  }
  const activityDrafts: ActivityDraft[] = []
  const activityIds = new Set<string>()
  const addActivity = (entry: ActivityEntry, project: ProjectInfo, issueId: string | null) => {
    if (activityIds.has(entry.id)) {
      warn("duplicate_activity_id", `duplicate historical activity id ${entry.id}; keeping the first`, {
        sourceId: entry.id,
      })
      return
    }
    ActivityEntry.parse(entry)
    activityIds.add(entry.id)
    const taskId =
      entry.kind === "task_event" ? entry.task.id : entry.kind === "message" ? (entry.task?.id ?? null) : null
    activityDrafts.push({ entry, projectId: project.id, issueId, taskId })
    counts.activityKinds[entry.kind] = (counts.activityKinds[entry.kind] ?? 0) + 1
  }
  const issueShape = (issue: IssueInfo) => ({
    id: issue.id,
    key: issue.key,
    title: issue.title,
  })

  for (const event of events) {
    const eventMessage = event.message
    if (!eventMessage) continue
    const project = projectOf(eventMessage.channel)
    const payload = event.payload

    if (event.type === "message.posted") {
      const current = currentById.get(eventMessage.id)
      if (!current) throw new Error(`Missing current message ${eventMessage.id} for historical post`)
      const message = current
      if (message.deleted) continue // never republish deleted content
      if (
        message.re === null &&
        (!!message.task ||
          taskIds.has(message.id) ||
          taskCreatedIds.has(message.id) ||
          message.labels["bord.kind"] === "task")
      ) {
        // Task roots are represented by their task.created event.
        continue
      }
      if (!project) {
        warn(
          "unmapped_activity_channel",
          `cannot record activity for message ${message.id}: unknown channel ${JSON.stringify(message.channel)}`,
          { sourceId: message.id, channel: message.channel }
        )
        continue
      }
      const base = {
        id: event.cursor,
        at: event.createdAt,
        project: { id: project.id, key: project.key },
      }

      if (message.labels["bord.kind"] === "issue") {
        const issue = resolveIssueCreated(message, project)
        if (issue) {
          addActivity(
            { ...base, kind: "issue_created", issue: issueShape(issue), actor: who(message.byActor) },
            project,
            issue.id
          )
          continue
        }
        // An orphan or mismatched issue root is a channel message.
      }

      if (message.labels["bord.event"] !== undefined) {
        const rootId = message.re
        const issue = rootId ? resolveIssueThreadRoot(rootId, project) : null
        if (issue && (!issue.exists || issue.boardThreadId === rootId)) {
          const diff = diffByIssueMessage.get(diffKey(issue.id, message.id))
          const hasDiff = diff !== undefined
          const changes = fieldChanges(diff)
          const note = noteOf(diff) ?? (hasDiff ? null : firstLine(message.text))
          addActivity(
            {
              ...base,
              kind: "issue_updated",
              issue: issueShape(issue),
              actor: who(message.byActor),
              changes,
              note,
            },
            project,
            issue.id
          )
          continue
        }
      }

      const rootId = message.re
      const rootTask = rootId !== null && isTaskRootId(rootId)
      let task: { id: string; title: string } | null = null
      let thread: "issue" | "task" | "channel" = "channel"
      let issue: IssueInfo | null
      if (rootTask && rootId) {
        task = { id: rootId, title: firstLine(rootTitle(rootId)) }
        thread = "task"
        issue = resolveMessageIssue(message, rootId, project)
      } else {
        const issueRoot = rootId ? resolveIssueThreadRoot(rootId, project) : null
        if (
          issueRoot &&
          rootId !== null &&
          message.re !== null &&
          (issueRoot.exists ? issueRoot.boardThreadId === rootId : true)
        ) {
          thread = "issue"
          issue = resolveMessageIssue(message, rootId, project) ?? issueRoot
        } else {
          issue = resolveMessageIssue(message, rootId, project)
        }
      }
      const author = resolveActorId(message.byActor)
      addActivity(
        {
          ...base,
          kind: "message",
          issue: issue ? issueShape(issue) : null,
          thread,
          task,
          message: {
            id: message.id,
            body: renderText(message.text),
            author,
            authorDisplay: authorDisplay(message, author),
            createdAt: message.createdAt,
            editedAt: message.editedAt,
          },
        },
        project,
        issue?.id ?? null
      )
      continue
    }

    if (event.type in TASK_EVENTS) {
      if (!project) {
        warn(
          "unmapped_activity_channel",
          `cannot record ${event.type} for task ${eventMessage.id}: unknown channel ${JSON.stringify(eventMessage.channel)}`,
          { sourceId: eventMessage.id, channel: eventMessage.channel }
        )
        continue
      }
      const rootId = eventMessage.id
      const currentRoot = currentById.get(rootId)
      if (!currentRoot) throw new Error(`Missing current task ${rootId}`)
      const message = currentRoot
      if (message.deleted) continue
      const issue = resolveRootIssue(rootId, project)
      const meta = TASK_EVENTS[event.type]!
      const stateCandidate = meta.state ?? eventMessage.task?.state ?? currentRoot?.task?.state
      const parsedState = TASK_STATE_VALUES.has(stateCandidate as TaskState) ? (stateCandidate as TaskState) : null
      const detailRaw =
        typeof payload.result === "string" ? payload.result : typeof payload.reason === "string" ? payload.reason : null
      addActivity(
        {
          id: event.cursor,
          at: event.createdAt,
          project: { id: project.id, key: project.key },
          issue: issue ? issueShape(issue) : null,
          kind: "task_event",
          actor: who(eventActorId(event)),
          task: { id: rootId, title: firstLine(rootTitle(rootId)) },
          event: event.type,
          state: parsedState,
          detail: detailRaw,
        },
        project,
        issue?.id ?? null
      )
    }
  }

  // Preserve any exporter warnings (for example missing feed events or channel mismatches).
  if (snapshot.checks && Array.isArray(snapshot.checks.warnings)) {
    for (const warning of snapshot.checks.warnings) {
      if (typeof warning === "string") warn("export_warning", warning)
    }
  }

  // Schedules are exported for audit/flagging only: there is no native scheduler,
  // and historical schedules must not be replayed.
  if (Array.isArray(snapshot.schedules)) {
    for (const raw of snapshot.schedules) {
      if (!raw || typeof raw !== "object") continue
      const schedule = raw as Record<string, unknown>
      counts.schedules++
      const state = typeof schedule.state === "string" ? schedule.state : "unknown"
      if (state === "pending") {
        counts.pendingSchedules++
        const id = schedule.id === undefined ? undefined : String(schedule.id)
        const channel = typeof schedule.channel === "string" ? schedule.channel : undefined
        warn(
          "pending_schedule_not_migrated",
          `pending schedule ${id ?? "(unknown)"} in ${channel ?? "(unknown)"} was not migrated or scheduled (no historical delivery)`,
          { ...(id ? { sourceId: id } : {}), ...(channel ? { channel } : {}) }
        )
      }
    }
  }

  counts.activity = activityDrafts.length
  for (let i = 0; i < activityDrafts.length; i += 100) {
    await tx.insert(activityTable).values(
      activityDrafts.slice(i, i + 100).map((draft) => ({
        projectId: draft.projectId,
        issueId: draft.issueId,
        taskId: draft.taskId,
        entry: draft.entry,
        createdAt: parseDate(draft.entry.at),
      }))
    )
  }

  // ── Reserve fresh message IDs above everything imported ───────────────────
  if (!dryRun) {
    const [seq] = await tx.execute<{ last_value: string; is_called: boolean }>(sql`
      select last_value::text as last_value, is_called from bord.message_id_seq
    `)
    if (seq) {
      const lastValue = BigInt(seq.last_value)
      const current = seq.is_called ? lastValue : lastValue - 1n
      if (maxId > current && maxId >= 1n) {
        await tx.execute(sql`select setval('bord.message_id_seq', ${maxId.toString()}::bigint, true)`)
      }
    }
  }
}

/** Run the importer CLI. Kept separate so tools/board-export/import.ts can call it. */
export async function runImportCli(argv: string[]): Promise<void> {
  let inputPath: string | undefined
  let databaseUrl = process.env.DATABASE_URL
  let reportPath: string | undefined
  let dryRun = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--input") inputPath = argv[++i]
    else if (arg === "--database-url") databaseUrl = argv[++i]
    else if (arg === "--report") reportPath = argv[++i]
    else if (arg === "--dry-run") dryRun = true
    else if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: import-board --input <snapshot.json> --database-url <postgres url> [--dry-run] [--report <report.json>]`
      )
      return
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!inputPath) throw new Error("--input is required")
  if (!databaseUrl) throw new Error("--database-url is required")

  const raw = await readFile(inputPath, "utf8")
  const snapshot: unknown = JSON.parse(raw)
  const { db, close } = createDb(databaseUrl, { max: 4 })
  try {
    const result = await importBoardSnapshot(db, snapshot, { dryRun })
    if (reportPath) await writeFile(reportPath, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    console.log(JSON.stringify(result, null, 2))
  } finally {
    await close()
  }
}

if (import.meta.main) {
  runImportCli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? (error.stack ?? error.message) : error)
    process.exitCode = 1
  })
}
