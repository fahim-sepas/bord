import type { Handlers } from "../http/router.ts"
import { listActivity } from "../services/activity.ts"

export const activityHandlers = {
  async listActivity({ deps, actor, query }) {
    return listActivity(deps, actor, query)
  },
} satisfies Handlers
