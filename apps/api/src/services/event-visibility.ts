import type { BordEvent } from "@bord/contracts"
import type { EventFilter } from "./events.ts"

/**
 * Pure equivalent of `eventWhere` in `services/events.ts`, used by the shared
 * live event reader. The SQL and this predicate must agree exactly: null vs
 * empty filters, null projects, per-user inbox events and admin visibility.
 */
export function eventVisible(filter: EventFilter, event: BordEvent): boolean {
  // `inArray(column, [])` is `false` in SQL; the predicate must hide every row
  // too, including rows whose projectId is null.
  if (filter.projectIds && (event.projectId === null || !filter.projectIds.includes(event.projectId))) return false
  if (filter.issueId && event.issueId !== filter.issueId) return false
  if (filter.types && !filter.types.includes(event.type)) return false

  if (filter.isAdmin) {
    // Admins see webhook.changed and every user's agent_key.changed; other
    // per-user events (inbox) stay per-user.
    return (
      event.userId === null ||
      event.type === "agent_key.changed" ||
      (Boolean(filter.userId) && event.userId === filter.userId)
    )
  }

  if (event.type === "webhook.changed") return false
  if (filter.userId) {
    return (
      (event.userId === null && event.type !== "agent_key.changed") ||
      event.userId === filter.userId
    )
  }
  return event.userId === null && event.type !== "agent_key.changed"
}
