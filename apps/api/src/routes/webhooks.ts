import type { Handlers } from "../http/router.ts"
import { createWebhook, deleteWebhook, getWebhook, listWebhooks, updateWebhook } from "../services/webhooks.ts"

export const webhookHandlers = {
  async listWebhooks({ deps }) {
    return listWebhooks(deps.db)
  },
  async createWebhook({ deps, actor, body }) {
    return createWebhook(deps.db, actor, body)
  },
  async getWebhook({ deps, params }) {
    return getWebhook(deps.db, params.webhook)
  },
  async updateWebhook({ deps, actor, params, body }) {
    return updateWebhook(deps.db, actor, params.webhook, body)
  },
  async deleteWebhook({ deps, actor, params }) {
    return deleteWebhook(deps.db, actor, params.webhook)
  },
} satisfies Handlers
