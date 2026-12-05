import type { Handlers } from "../http/router.ts"
import { createAgentKey, listAgentKeys, revokeAgentKey } from "../services/agent-keys.ts"

export const agentKeyHandlers = {
  async listAgentKeys({ deps, actor, query }) {
    return listAgentKeys(deps.db, actor, query)
  },
  async createAgentKey({ deps, actor, body }) {
    return createAgentKey(deps.db, actor, body)
  },
  async revokeAgentKey({ deps, actor, params }) {
    return revokeAgentKey(deps.db, actor, params.agentKey)
  },
} satisfies Handlers
