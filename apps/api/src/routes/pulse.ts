import type { Handlers } from "../http/router.ts"
import { getPulse, getPulseSummary } from "../services/pulse.ts"

export const pulseHandlers = {
  async getPulse({ deps, actor, query }) {
    return getPulse(deps, actor, query)
  },
  async getPulseSummary({ deps, actor, query }) {
    return getPulseSummary(deps, actor, query)
  },
} satisfies Handlers
