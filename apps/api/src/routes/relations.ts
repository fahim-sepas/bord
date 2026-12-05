import type { Handlers } from "../http/router.ts"
import { addRelation, listRelations, removeRelation } from "../services/relations.ts"

export const relationHandlers = {
  async listRelations({ deps, actor, params }) {
    return { items: await listRelations(deps.db, actor, params.issue), nextCursor: null }
  },
  async addRelation({ deps, actor, params, body }) {
    return addRelation(deps.db, actor, params.issue, body)
  },
  async removeRelation({ deps, actor, params }) {
    await removeRelation(deps.db, actor, params.issue, params.relation)
    return { ok: true as const }
  },
} satisfies Handlers
