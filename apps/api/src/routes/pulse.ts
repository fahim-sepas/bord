import type { Handlers } from "../http/router.ts"
import { getPulse } from "../services/pulse.ts"

export const pulseHandlers = {
  async getPulse({ deps, actor, query }) {
    return getPulse(deps, actor, query)
  },
} satisfies Handlers
