import type { Handlers } from "../http/router.ts"
import { createSavedView, deleteSavedView, getSavedView, listSavedViews, updateSavedView } from "../services/views.ts"

export const viewHandlers = {
  async listSavedViews({ deps, actor }) {
    return { items: await listSavedViews(deps.db, actor), nextCursor: null }
  },
  async createSavedView({ deps, actor, body }) {
    return createSavedView(deps.db, actor, body)
  },
  async getSavedView({ deps, actor, params }) {
    return getSavedView(deps.db, actor, params.view)
  },
  async updateSavedView({ deps, actor, params, body }) {
    return updateSavedView(deps.db, actor, params.view, body)
  },
  async deleteSavedView({ deps, actor, params }) {
    await deleteSavedView(deps.db, actor, params.view)
    return { ok: true as const }
  },
} satisfies Handlers
