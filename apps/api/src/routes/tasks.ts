import type { Handlers } from "../http/router.ts"
import { waitTask } from "../services/task-wait.ts"
import {
  reopenTask,
  approveTask,
  blockTask,
  cancelTask,
  claimTask,
  completeTask,
  createTask,
  failTask,
  getTask,
  listPendingApprovals,
  listTasks,
  releaseTask,
  renewTask,
  unblockTask,
} from "../services/tasks.ts"

export const taskHandlers = {
  async listTasks({ deps, actor, params, query }) {
    return listTasks(deps, actor, params.issue, query)
  },
  async createTask({ deps, actor, c, params, body }) {
    return createTask(deps, actor, params.issue, body, c.req.header("Idempotency-Key"))
  },
  async getTask({ deps, actor, params }) {
    return getTask(deps, actor, params.task)
  },
  async waitTask({ deps, actor, params, query, c }) {
    return waitTask(deps, actor, params.task, query, c.req.raw.signal)
  },
  async claimTask({ deps, actor, params, body }) {
    return claimTask(deps, actor, params.task, body)
  },
  async renewTask({ deps, actor, params, body }) {
    return renewTask(deps, actor, params.task, body)
  },
  async releaseTask({ deps, actor, params, body }) {
    return releaseTask(deps, actor, params.task, body)
  },
  async completeTask({ deps, actor, params, body }) {
    return completeTask(deps, actor, params.task, body)
  },
  async failTask({ deps, actor, params, body }) {
    return failTask(deps, actor, params.task, body)
  },
  async blockTask({ deps, actor, params, body }) {
    return blockTask(deps, actor, params.task, body)
  },
  async unblockTask({ deps, actor, params, body }) {
    return unblockTask(deps, actor, params.task, body)
  },
  async cancelTask({ deps, actor, params, body }) {
    return cancelTask(deps, actor, params.task, body)
  },
  async reopenTask({ deps, actor, params, body }) {
    return reopenTask(deps, actor, params.task, body)
  },
  async approveTask({ deps, actor, params }) {
    return approveTask(deps, actor, params.task)
  },
  async listApprovals({ deps, actor, query }) {
    return listPendingApprovals(deps, actor, query)
  },
} satisfies Handlers
