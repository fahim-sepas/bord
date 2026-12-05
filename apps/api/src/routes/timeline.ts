import type { Handlers } from "../http/router.ts"
import { getTimeline } from "../services/timeline.ts"

export const timelineHandlers = {
  async getTimeline({ deps, actor, params, query }) {
    return getTimeline(deps, actor, params.issue, query)
  },
} satisfies Handlers
