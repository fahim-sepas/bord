import type { Handlers } from "../http/router.ts"
import { archiveIssue, createIssue, deleteIssue, getIssue, listIssues, updateIssue } from "../services/issues.ts"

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
  async updateIssue({ deps, actor, params, body }) {
    return updateIssue(deps, actor, params.issue, body)
  },
  async archiveIssue({ deps, actor, params, body }) {
    return archiveIssue(deps, actor, params.issue, body.archived)
  },
  async deleteIssue({ deps, actor, params }) {
    await deleteIssue(deps, actor, params.issue)
    return { ok: true as const }
  },
} satisfies Handlers
