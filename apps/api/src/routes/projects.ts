import type { Handlers } from "../http/router.ts"
import { createProject, findProject, listProjects, toProject, updateProject } from "../services/projects.ts"

export const projectHandlers = {
  async listProjects({ deps, actor, query }) {
    return { items: await listProjects(deps.db, actor, query), nextCursor: null }
  },
  async createProject({ deps, actor, body }) {
    return createProject(deps, actor, body)
  },
  async getProject({ deps, actor, params }) {
    return toProject(await findProject(deps.db, actor, params.project))
  },
  async updateProject({ deps, actor, params, body }) {
    return updateProject(deps.db, actor, params.project, body)
  },
} satisfies Handlers
