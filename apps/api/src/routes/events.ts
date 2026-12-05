import { projects } from "@bord/db"
import { inArray, or } from "drizzle-orm"
import type { Handlers } from "../http/router.ts"
import { badRequest } from "../http/errors.ts"
import { eventStream, type EventFilter, headCursor } from "../services/events.ts"
import { findIssue } from "../services/issues.ts"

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
    }

    const resume = query.after ?? c.req.header("last-event-id")
    let start: number
    if (resume !== undefined && resume !== "") {
      if (!/^\d+$/.test(resume)) throw badRequest("invalid cursor: pass back an event's cursor")
      start = Number(resume)
    } else start = await headCursor(deps.db)

    return eventStream(deps.db, filter, start, { signal: c.req.raw.signal })
  },
} satisfies Handlers
