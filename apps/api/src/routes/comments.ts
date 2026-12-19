import type { Handlers } from "../http/router.ts"
import { createComment, listComments } from "../services/comments.ts"

export const commentHandlers = {
  async listComments({ deps, actor, params, query }) {
    return listComments(deps, actor, params.issue, query)
  },
  async createComment({ deps, actor, c, params, body }) {
    return createComment(deps, actor, params.issue, body, c.req.header("Idempotency-Key"))
  },
} satisfies Handlers
