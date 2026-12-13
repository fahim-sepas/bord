import { agentKeys, type Db, projects, users } from "@bord/db"
import { and, eq, inArray, isNull, or } from "drizzle-orm"
import { type Actor, actorUser, isAdmin } from "../auth/types.ts"
import type { Handlers } from "../http/router.ts"
import { badRequest } from "../http/errors.ts"
import { eventStream, type EventFilter, headCursor } from "../services/events.ts"
import { findIssue } from "../services/issues.ts"

/**
 * Re-checked while a stream is open: auth runs once per request, so without
 * this a person deactivated (or an agent key revoked) mid-stream keeps
 * receiving events.
 */
async function stillAllowed(db: Db, actor: Actor): Promise<boolean> {
  const [person] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, actorUser(actor).id), isNull(users.deactivatedAt)))
  if (!person) return false
  if (actor.kind === "user") return true
  const [key] = await db
    .select({ id: agentKeys.id })
    .from(agentKeys)
    .where(and(eq(agentKeys.id, actor.agentKeyId), isNull(agentKeys.revokedAt)))
  return Boolean(key)
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const eventHandlers = {
  /**
   * SSE from event_log. Resume with `?after=<cursor>` or `Last-Event-ID`;
   * neither starts at the head (only new events). A project-scoped agent only
   * ever sees its project; per-user events (`inbox.changed`) reach only their user.
   */
  async events({ deps, actor, query, c }) {
    const scope = actor.kind === "agent" ? actor.projectScope : null
    let projectIds: string[] | null = scope ? [scope] : null
    if (query.project?.length) {
      const ids = query.project.filter((p) => UUID.test(p))
      const keys = query.project.filter((p) => !UUID.test(p)).map((p) => p.toUpperCase())
      const rows = await deps.db
        .select({ id: projects.id })
        .from(projects)
        .where(or(ids.length ? inArray(projects.id, ids) : undefined, keys.length ? inArray(projects.key, keys) : undefined))
      const asked = rows.map((r) => r.id)
      projectIds = projectIds ? asked.filter((id) => projectIds!.includes(id)) : asked
    }
    const issueId = query.issue ? (await findIssue(deps.db, actor, query.issue)).issue.id : null
    const filter: EventFilter = {
      projectIds,
      issueId,
      types: query.type?.length ? query.type : null,
      userId: actor.kind === "user" ? actor.user.id : null,
      isAdmin: isAdmin(actor),
    }

    const resume = query.after ?? c.req.header("last-event-id")
    let start: number
    if (resume !== undefined && resume !== "") {
      if (!/^\d+$/.test(resume)) throw badRequest("invalid cursor: pass back an event's cursor")
      start = Number(resume)
    } else start = await headCursor(deps.db)

    return eventStream(deps.db, filter, start, {
      signal: c.req.raw.signal,
      stillAllowed: () => stillAllowed(deps.db, actor),
    })
  },
} satisfies Handlers
