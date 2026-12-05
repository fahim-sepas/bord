import type { Handlers } from "../http/router.ts"
import { listInbox, markInboxRead } from "../services/inbox.ts"

export const inboxHandlers = {
  async listInbox({ deps, actor, query }) {
    return listInbox(deps.db, actor, query)
  },
  async markInboxRead({ deps, actor, body }) {
    return markInboxRead(deps.db, actor, body)
  },
} satisfies Handlers
