import { type ActivityEntry, type ActivityPage, type ParsedQuery } from "@bord/contracts"
import { type Db, activity, issues } from "@bord/db"
import { and, asc, desc, eq, gt, inArray, sql, type SQL } from "drizzle-orm"
import type { Actor } from "../auth/types.ts"
import { badRequest } from "../http/errors.ts"
import { findProject } from "./projects.ts"

/** The newest entries a first read considers before filtering `who` and limiting. */
const LATEST_SCAN = 100
/** Forward reads stop after this many raw entries, like the old feed cap. */
const FORWARD_MAX = 2_000

/**
 * The activity feed: durable native history over the projects the caller can
 * read, newest first. Without `after` it answers the newest entries; with it,
 * what happened since. The cursor is a versioned history position.
 */
export async function listActivity(
  deps: { db: Db },
  actor: Actor,
  query: ParsedQuery<"listActivity">
): Promise<ActivityPage> {
  const scope = actor.kind === "agent" ? actor.projectScope : null
  const projectRef = query.project ?? scope
  const where: SQL[] = []
  if (projectRef) where.push(eq(activity.projectId, (await findProject(deps.db, actor, projectRef)).id))

  const who = query.who
  const matchesWho = (entry: ActivityEntry): boolean => {
    if (who === "everyone") return true
    const ref = entry.kind === "message" ? entry.message.author : entry.actor
    return ref?.kind === (who === "agents" ? "agent" : "user")
  }

  let items: ActivityEntry[]
  let cursor: string
  let more = false
  if (query.after) {
    const after = decodeCursor(query.after)
    const rows = await deps.db
      .select()
      .from(activity)
      .where(and(...where, gt(activity.position, after)))
      .orderBy(asc(activity.position))
      .limit(FORWARD_MAX + 1)
    more = rows.length > FORWARD_MAX
    const raw = more ? rows.slice(0, FORWARD_MAX) : rows
    const last = raw.at(-1)?.position ?? after
    items = raw
      .map((row) => row.entry)
      .filter(matchesWho)
      .reverse()
    cursor = encodeCursor(last)
  } else {
    const base = where.length ? and(...where) : undefined
    const rows = await deps.db.select().from(activity).where(base).orderBy(desc(activity.position)).limit(LATEST_SCAN)
    items = rows
      .map((row) => row.entry)
      .filter(matchesWho)
      .slice(0, query.limit)
    cursor = encodeCursor(rows[0]?.position ?? 0)
  }

  items = await hideDeletedIssueTitles(deps.db, items)
  return { items, cursor, more }
}

/** Activity keeps snapshots, but an issue deleted since must not leak its old title. */
async function hideDeletedIssueTitles(db: Db, entries: ActivityEntry[]): Promise<ActivityEntry[]> {
  const ids = [...new Set(entries.flatMap((entry) => (entry.issue ? [entry.issue.id] : [])))]
  if (ids.length === 0) return entries
  const found = await db.select({ id: issues.id }).from(issues).where(inArray(issues.id, ids))
  const alive = new Set(found.map((row) => row.id))
  if (entries.every((entry) => !entry.issue || alive.has(entry.issue.id))) return entries
  return entries.map((entry) =>
    entry.issue && !alive.has(entry.issue.id) ? { ...entry, issue: { ...entry.issue, title: null } } : entry
  )
}

function encodeCursor(position: number) {
  return Buffer.from(JSON.stringify({ v: 1, p: position })).toString("base64url")
}

function decodeCursor(cursor: string): number {
  try {
    const { v, p } = JSON.parse(Buffer.from(cursor, "base64url").toString()) as { v?: unknown; p?: unknown }
    if (v === 1 && typeof p === "number" && Number.isInteger(p) && p >= 0) return p
  } catch {}
  throw badRequest("invalid or outdated cursor")
}
