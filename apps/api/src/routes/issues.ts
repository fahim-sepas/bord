import type { Handlers } from "../http/router.ts"
import { createIssue, getIssue, listIssues } from "../services/issues.ts"

export const issueHandlers = {
  async listIssues({ deps, actor, query }) {
    return listIssues(deps.db, actor, query)
  },
  async createIssue({ deps, actor, body }) {
    return createIssue(deps, actor, body)
  },
  async getIssue({ deps, actor, params }) {
    return getIssue(deps.db, actor, params.issue)
  },
} satisfies Handlers
