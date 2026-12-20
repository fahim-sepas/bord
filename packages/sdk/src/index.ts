// The public bord SDK: one typed method per route in @bord/contracts.
import type { RouteBody, RouteName, RouteQuery } from "@bord/contracts"
import { createRequester } from "./client.ts"
import type { BordClientOptions, BordRequestInit } from "./client.ts"

export { BordApiError } from "./client.ts"
export type { BordClientOptions, BordRequestInit } from "./client.ts"

/**
 * Build a client. Defaults to same-origin requests with the dev cookie; pass
 * `agentKey` for agents or `userId` for scripts.
 */
export function createBordClient(options: BordClientOptions = {}) {
  const { request, events: streamEvents } = createRequester(options)

  return {
    /** Escape hatch for raw route names. */
    request,

    // ── meta ────────────────────────────────────────────────────────────────
    downloadAttachment: (attachment: string, init?: BordRequestInit) =>
      request("downloadAttachment", { params: { attachment } }, init),
    health: (init?: BordRequestInit) => request("health", {}, init),
    me: (init?: BordRequestInit) => request("me", {}, init),
    auth: {
      config: (init?: BordRequestInit) => request("authConfig", {}, init),
    },
    dev: {
      login: (body: RouteBody<"devLogin">, init?: BordRequestInit) =>
        request("devLogin", { body }, init),
      logout: (init?: BordRequestInit) => request("devLogout", {}, init),
    },

    // ── users ───────────────────────────────────────────────────────────────
    users: {
      list: (init?: BordRequestInit) => request("listUsers", {}, init),
      get: (user: string, init?: BordRequestInit) =>
        request("getUser", { params: { user } }, init),
      /** Admin. Answers the one-time password once. */
      create: (body: RouteBody<"createUser">, init?: BordRequestInit) =>
        request("createUser", { body }, init),
      /** Admin: name, email, role, `deactivated`. */
      update: (
        user: string,
        body: RouteBody<"updateUser">,
        init?: BordRequestInit
      ) => request("updateUser", { params: { user }, body }, init),
      /** Admin. Answers the new one-time password once; signs them out everywhere. */
      resetPassword: (user: string, init?: BordRequestInit) =>
        request("resetUserPassword", { params: { user } }, init),
    },

    // ── projects ────────────────────────────────────────────────────────────
    projects: {
      list: (query?: RouteQuery<"listProjects">, init?: BordRequestInit) =>
        request("listProjects", { query }, init),
      create: (body: RouteBody<"createProject">, init?: BordRequestInit) =>
        request("createProject", { body }, init),
      get: (project: string, init?: BordRequestInit) =>
        request("getProject", { params: { project } }, init),
      update: (
        project: string,
        body: RouteBody<"updateProject">,
        init?: BordRequestInit
      ) => request("updateProject", { params: { project }, body }, init),
    },

    // ── issues ──────────────────────────────────────────────────────────────
    issues: {
      list: (query?: RouteQuery<"listIssues">, init?: BordRequestInit) =>
        request("listIssues", { query }, init),
      create: (body: RouteBody<"createIssue">, init?: BordRequestInit) =>
        request("createIssue", { body }, init),
      get: (issue: string, init?: BordRequestInit) =>
        request("getIssue", { params: { issue } }, init),
      update: (
        issue: string,
        body: RouteBody<"updateIssue">,
        init?: BordRequestInit
      ) => request("updateIssue", { params: { issue }, body }, init),
      move: (
        issue: string,
        body: RouteBody<"moveIssue">,
        init?: BordRequestInit
      ) => request("moveIssue", { params: { issue }, body }, init),
      archive: (
        issue: string,
        body: RouteBody<"archiveIssue"> = {},
        init?: BordRequestInit
      ) => request("archiveIssue", { params: { issue }, body }, init),
      delete: (issue: string, init?: BordRequestInit) =>
        request("deleteIssue", { params: { issue } }, init),
    },

    // ── relations ───────────────────────────────────────────────────────────
    relations: {
      list: (issue: string, init?: BordRequestInit) =>
        request("listRelations", { params: { issue } }, init),
      add: (
        issue: string,
        body: RouteBody<"addRelation">,
        init?: BordRequestInit
      ) => request("addRelation", { params: { issue }, body }, init),
      remove: (issue: string, relation: string, init?: BordRequestInit) =>
        request("removeRelation", { params: { issue, relation } }, init),
    },

    // ── comments and timeline ───────────────────────────────────────────────
    comments: {
      list: (
        issue: string,
        query?: RouteQuery<"listComments">,
        init?: BordRequestInit
      ) => request("listComments", { params: { issue }, query }, init),
      create: (
        issue: string,
        body: RouteBody<"createComment">,
        init?: BordRequestInit
      ) => request("createComment", { params: { issue }, body }, init),
    },
    timeline: {
      get: (
        issue: string,
        query?: RouteQuery<"getTimeline">,
        init?: BordRequestInit
      ) => request("getTimeline", { params: { issue }, query }, init),
    },
    activity: {
      list: (query?: RouteQuery<"listActivity">, init?: BordRequestInit) =>
        request("listActivity", { query }, init),
    },

    // ── tasks ───────────────────────────────────────────────────────────────
    tasks: {
      list: (
        issue: string,
        query?: RouteQuery<"listTasks">,
        init?: BordRequestInit
      ) => request("listTasks", { params: { issue }, query }, init),
      create: (
        issue: string,
        body: RouteBody<"createTask">,
        init?: BordRequestInit
      ) => request("createTask", { params: { issue }, body }, init),
      get: (task: string, init?: BordRequestInit) =>
        request("getTask", { params: { task } }, init),
      claim: (
        task: string,
        body: RouteBody<"claimTask"> = {},
        init?: BordRequestInit
      ) => request("claimTask", { params: { task }, body }, init),
      renew: (
        task: string,
        body: RouteBody<"renewTask">,
        init?: BordRequestInit
      ) => request("renewTask", { params: { task }, body }, init),
      release: (
        task: string,
        body: RouteBody<"releaseTask">,
        init?: BordRequestInit
      ) => request("releaseTask", { params: { task }, body }, init),
      complete: (
        task: string,
        body: RouteBody<"completeTask">,
        init?: BordRequestInit
      ) => request("completeTask", { params: { task }, body }, init),
      fail: (
        task: string,
        body: RouteBody<"failTask">,
        init?: BordRequestInit
      ) => request("failTask", { params: { task }, body }, init),
      block: (
        task: string,
        body: RouteBody<"blockTask">,
        init?: BordRequestInit
      ) => request("blockTask", { params: { task }, body }, init),
      unblock: (
        task: string,
        body: RouteBody<"unblockTask"> = {},
        init?: BordRequestInit
      ) => request("unblockTask", { params: { task }, body }, init),
      /** Long-polls up to `timeout` seconds (max 120); call again to wait longer. */
      wait: (
        task: string,
        query?: RouteQuery<"waitTask">,
        init?: BordRequestInit
      ) => request("waitTask", { params: { task }, query }, init),
      cancel: (
        task: string,
        body: RouteBody<"cancelTask">,
        init?: BordRequestInit
      ) => request("cancelTask", { params: { task }, body }, init),
      reopen: (task: string, body: RouteBody<"reopenTask"> = {}, init?: BordRequestInit) =>
        request("reopenTask", { params: { task }, body }, init),
      approve: (task: string, init?: BordRequestInit) =>
        request("approveTask", { params: { task }, body: {} }, init),
    },

    // ── approval gate & pulse ───────────────────────────────────────────────
    approvals: {
      /** Tasks held by the approval gate across live projects (people only). */
      list: (query?: RouteQuery<"listApprovals">, init?: BordRequestInit) =>
        request("listApprovals", { query }, init),
    },
    pulse: {
      /** Live human-agent pulse: ranked attention queue, active agent fleet, and ready tasks. */
      get: (query?: RouteQuery<"getPulse">, init?: BordRequestInit) =>
        request("getPulse", { query }, init),
      /** Compact pulse totals (counts, autonomy, attention count) from issue aggregates. */
      summary: (query?: RouteQuery<"getPulseSummary">, init?: BordRequestInit) =>
        request("getPulseSummary", { query }, init),
    },

    // ── saved views ─────────────────────────────────────────────────────────
    views: {
      list: (init?: BordRequestInit) => request("listSavedViews", {}, init),
      create: (body: RouteBody<"createSavedView">, init?: BordRequestInit) =>
        request("createSavedView", { body }, init),
      get: (view: string, init?: BordRequestInit) =>
        request("getSavedView", { params: { view } }, init),
      update: (
        view: string,
        body: RouteBody<"updateSavedView">,
        init?: BordRequestInit
      ) => request("updateSavedView", { params: { view }, body }, init),
      delete: (view: string, init?: BordRequestInit) =>
        request("deleteSavedView", { params: { view } }, init),
    },

    // ── inbox ───────────────────────────────────────────────────────────────
    inbox: {
      list: (query?: RouteQuery<"listInbox">, init?: BordRequestInit) =>
        request("listInbox", { query }, init),
      markRead: (
        body: RouteBody<"markInboxRead"> = {},
        init?: BordRequestInit
      ) => request("markInboxRead", { body }, init),
    },

    // ── agent keys ──────────────────────────────────────────────────────────
    agentKeys: {
      list: (query?: RouteQuery<"listAgentKeys">, init?: BordRequestInit) =>
        request("listAgentKeys", { query }, init),
      create: (body: RouteBody<"createAgentKey">, init?: BordRequestInit) =>
        request("createAgentKey", { body }, init),
      revoke: (agentKey: string, init?: BordRequestInit) =>
        request("revokeAgentKey", { params: { agentKey } }, init),
    },

    // ── webhooks ────────────────────────────────────────────────────────────
    webhooks: {
      list: (init?: BordRequestInit) => request("listWebhooks", {}, init),
      create: (body: RouteBody<"createWebhook">, init?: BordRequestInit) =>
        request("createWebhook", { body }, init),
      get: (webhook: string, init?: BordRequestInit) =>
        request("getWebhook", { params: { webhook } }, init),
      update: (
        webhook: string,
        body: RouteBody<"updateWebhook">,
        init?: BordRequestInit
      ) => request("updateWebhook", { params: { webhook }, body }, init),
      delete: (webhook: string, init?: BordRequestInit) =>
        request("deleteWebhook", { params: { webhook } }, init),
    },

    // ── live updates ────────────────────────────────────────────────────────
    events: (query?: RouteQuery<"events">, init?: BordRequestInit) =>
      streamEvents(query, init),
  }
}

export type BordClient = ReturnType<typeof createBordClient>

/**
 * Compile-time completeness: add a route to `routes` without a client method
 * and this object fails to typecheck.
 */
const covered = {
  health: true,
  downloadAttachment: true,
  authConfig: true,
  me: true,
  devLogin: true,
  devLogout: true,
  listUsers: true,
  getUser: true,
  listProjects: true,
  createProject: true,
  getProject: true,
  updateProject: true,
  listIssues: true,
  createIssue: true,
  getIssue: true,
  updateIssue: true,
  moveIssue: true,
  archiveIssue: true,
  deleteIssue: true,
  listRelations: true,
  addRelation: true,
  removeRelation: true,
  listComments: true,
  createComment: true,
  getTimeline: true,
  listActivity: true,
  listTasks: true,
  createTask: true,
  getTask: true,
  claimTask: true,
  renewTask: true,
  releaseTask: true,
  completeTask: true,
  failTask: true,
  blockTask: true,
  unblockTask: true,
  waitTask: true,
  cancelTask: true,
  reopenTask: true,
  approveTask: true,
  listSavedViews: true,
  createSavedView: true,
  getSavedView: true,
  updateSavedView: true,
  deleteSavedView: true,
  listInbox: true,
  markInboxRead: true,
  listAgentKeys: true,
  createAgentKey: true,
  revokeAgentKey: true,
  listWebhooks: true,
  createWebhook: true,
  getWebhook: true,
  updateWebhook: true,
  deleteWebhook: true,
  events: true,
  createUser: true,
  updateUser: true,
  resetUserPassword: true,
  listApprovals: true,
  getPulse: true,
  getPulseSummary: true,
} satisfies Record<RouteName, true>
