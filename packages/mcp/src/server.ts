// The bord MCP server: issue and task tools over stdio, acting as an agent key.
import { DEFAULT_LEASE_SECONDS } from "@bord/contracts"
import type {
  InboxListQuery,
  TaskWait,
  IssueListQuery,
  TaskListQuery,
  TimelineQuery,
} from "@bord/contracts"
import {
  BordApiError,
  createBordClient,
  type BordClient,
} from "@bord/sdk"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import { appToolMeta, registerBordApps } from "./apps.ts"
import { readConfig, type BordMcpConfig } from "./config.ts"
import {
  renderClaimedTask,
  renderCreatedTask,
  renderInbox,
  renderIssueDetail,
  renderIssueLine,
  renderIssues,
  renderMe,
  renderProject,
  renderProjects,
  renderPulse,
  renderRenewedTask,
  renderTask,
  renderTaskWait,
  renderTasks,
  renderTimeline,
} from "./format.ts"

const SERVER_INFO = { name: "bord", version: "0.0.1" }

const INSTRUCTIONS = `bord is a self-hosted issue and task tracker for people and AI agents.
Humans own issues; agents do tasks. Before acting on an issue, read it and its timeline.
Claim a task before working on it, renew its lease while you work, and complete it with a
result note that contains proof (commit sha, test output, links). If requirements are
ambiguous, block the task with a question for a human instead of guessing, then wait for the
answer with wait_for_task and while="blocked".
Agents cannot move an issue to done or canceled; task progress and merged merge requests do that.
If a task fails, a person reopens that same task in place in bord; agents cannot reopen tasks and
must never create a replacement task for a failed one.`

const ISSUE_STATES = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "canceled",
] as const
const TASK_STATES = [
  "waiting",
  "ready",
  "claimed",
  "blocked",
  "completed",
  "failed",
  "canceled",
] as const
const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const
const ISSUE_SORTS = [
  "updated_desc",
  "created_desc",
  "created_asc",
  "priority",
  "due_date",
  "manual",
] as const

/** Accept one value or a list, and always hand the SDK a list. */
function listOf<T>(value: T | T[] | undefined): T[] | undefined {
  if (value === undefined) return undefined
  return Array.isArray(value) ? value : [value]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Readable text, then the same data as pretty JSON. */
function ok(data: unknown, text: string): CallToolResult {
  return {
    content: [
      { type: "text", text },
      { type: "text", text: JSON.stringify(data, null, 2) },
    ],
    ...(isRecord(data) ? { structuredContent: data } : {}),
  }
}

/** One-line description of an error, keeping bord's error code. */
function describeError(error: unknown): string {
  if (error instanceof BordApiError) {
    return error.status === 501
      ? "not implemented on this server yet"
      : `${error.code}: ${error.message}`
  }
  return error instanceof Error ? error.message : String(error)
}

/** Map bord API errors to MCP tool errors, keeping the API's error code. */
function fail(error: unknown): CallToolResult {
  if (error instanceof BordApiError) {
    const text =
      error.status === 501
        ? `not implemented on this server yet (${error.code}): ${error.message}`
        : `bord error ${error.code} (HTTP ${error.status}): ${error.message}`
    const payload = {
      error: {
        status: error.status,
        code: error.code,
        message: error.message,
        details: error.details,
      },
    }
    return {
      isError: true,
      content: [
        { type: "text", text },
        { type: "text", text: JSON.stringify(payload, null, 2) },
      ],
      structuredContent: payload,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  const payload = { error: { code: "client_error", message } }
  return {
    isError: true,
    content: [{ type: "text", text: `bord request failed: ${message}` }],
    structuredContent: payload,
  }
}

async function run<T>(
  fn: () => Promise<T>,
  render: (data: T) => string
): Promise<CallToolResult> {
  try {
    const data = await fn()
    return ok(data, render(data))
  } catch (error) {
    return fail(error)
  }
}

/**
 * Calls `wait` (which the api holds up to 120s) until it answers with
 * something other than a timeout, or the deadline. A dropped connection or a
 * 5xx (the api restarting) is retried after a pause, not the end of the wait.
 */
async function waitLoop(
  deadline: number,
  signal: AbortSignal | undefined,
  wait: (timeout: number) => Promise<TaskWait>
): Promise<TaskWait> {
  let last: TaskWait | undefined
  for (;;) {
    const left = Math.ceil((deadline - Date.now()) / 1000)
    if (last && (last.reason !== "timeout" || left <= 0 || signal?.aborted)) return last
    try {
      last = await wait(Math.max(1, Math.min(120, left)))
    } catch (error) {
      const transient = !(error instanceof BordApiError) || error.status >= 500
      if (!transient || signal?.aborted || Date.now() > deadline - 2_000) throw error
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  }
}

export type BordMcpServerOptions = {
  /** A ready client, so tests can inject a mocked fetch. */
  client: BordClient
  /** Echoed by `whoami`; defaults to the client's origin when known. */
  baseUrl?: string
  /** bord web app origin, for "Open in bord" links in the MCP App views. */
  webUrl?: string
}

/**
 * Build the server with every bord tool registered. Call `connect(transport)`
 * on the result to serve it (see `bin.ts` for stdio).
 */
export function createBordMcpServer(options: BordMcpServerOptions): McpServer {
  const { client } = options
  const baseUrl = options.baseUrl ?? ""
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS })
  registerBordApps(server, options.webUrl ?? baseUrl)

  // ── identity ─────────────────────────────────────────────────────────────
  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Show which person this agent key acts for (e.g. \"claude via ronin\"), the owner's role, and any project scope. Call this first when you need to know your permissions.",
      annotations: { readOnlyHint: true },
    },
    () => run(() => client.me(), (me) => renderMe(me, baseUrl || "(configured BORD_URL)"))
  )

  // ── projects ─────────────────────────────────────────────────────────────
  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description:
        "List bord projects with their short keys (issues read API-12) and whether agent-created tasks need human approval. Use a project key or id as the `project` filter for list_issues.",
      inputSchema: {
        archived: z
          .boolean()
          .optional()
          .describe("Include archived projects when true. Default false."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ archived }) =>
      run(
        () => client.projects.list(archived === undefined ? undefined : { archived }),
        renderProjects
      )
  )

  // ── issues ───────────────────────────────────────────────────────────────
  server.registerTool(
    "list_issues",
    {
      title: "List and filter issues",
      description:
        "Find issues. Filter by project, state, assignee ('me' or 'none'), labels (every given label must match), priority, full-text query, or needsInput. Archived issues are excluded unless archived=true. Results are paginated; pass the returned cursor back as `cursor`.",
      inputSchema: {
        project: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Project ids or keys, e.g. \"API\" or [\"API\", \"WEB\"]."),
        state: z
          .union([z.enum(ISSUE_STATES), z.array(z.enum(ISSUE_STATES))])
          .optional()
          .describe("One state or a list of states."),
        assignee: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("User ids or usernames, plus \"me\" and \"none\" (unassigned)."),
        label: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("key=value labels; every one must match, e.g. [\"type=bug\"]."),
        priority: z
          .union([z.enum(PRIORITIES), z.array(z.enum(PRIORITIES))])
          .optional()
          .describe("One priority or a list."),
        q: z.string().optional().describe("Full-text search over title and description."),
        archived: z
          .boolean()
          .optional()
          .describe("true lists archived issues only. Default false (live issues)."),
        needsInput: z
          .boolean()
          .optional()
          .describe("true only issues waiting on a human answer."),
        sort: z.enum(ISSUE_SORTS).optional().describe("Default updated_desc."),
        limit: z.number().int().min(1).max(200).optional().describe("Page size, max 200."),
        cursor: z.string().optional().describe("Opaque cursor from a previous page."),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      run(
        () =>
          client.issues.list({
            project: listOf(args.project),
            state: listOf(args.state),
            assignee: listOf(args.assignee),
            label: listOf(args.label),
            priority: listOf(args.priority),
            q: args.q,
            archived: args.archived,
            needsInput: args.needsInput,
            sort: args.sort,
            limit: args.limit,
            cursor: args.cursor,
          } as IssueListQuery),
        renderIssues
      )
  )

  server.registerTool(
    "get_issue",
    {
      title: "Read one issue",
      description:
        "Read an issue by key (e.g. API-12) or id, together with its tasks and relations. Do this before working on it: the description and task list are the requirements.",
      inputSchema: {
        issue: z.string().min(1).describe("Issue key (API-12) or id."),
        taskLimit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe("How many tasks to include. Default 50."),
      },
      annotations: { readOnlyHint: true },
      ...appToolMeta("issue"),
    },
    ({ issue, taskLimit }) =>
      run(
        async () => {
          const found = await client.issues.get(issue)
          // Tasks/relations may still be 501 on a young server. Return the issue
          // regardless, and say which part is missing.
          const [tasks, relations] = await Promise.allSettled([
            client.tasks.list(found.key, { limit: taskLimit ?? 50 }),
            client.relations.list(found.key),
          ])
          const unavailable: string[] = []
          if (tasks.status === "rejected") {
            unavailable.push(`tasks: ${describeError(tasks.reason)}`)
          }
          if (relations.status === "rejected") {
            unavailable.push(`relations: ${describeError(relations.reason)}`)
          }
          return {
            issue: found,
            tasks: tasks.status === "fulfilled" ? tasks.value : null,
            relations: relations.status === "fulfilled" ? relations.value : null,
            unavailable,
          }
        },
        ({ issue, tasks, relations, unavailable }) =>
          renderIssueDetail(issue, tasks, relations, unavailable)
      )
  )

  server.registerTool(
    "create_issue",
    {
      title: "Create an issue",
      description:
        "Create an issue in a project and its timeline thread. Issues need a human owner; set assigneeUserId when you know who accounts for it. Agents can create issues but cannot move them to done or canceled later.",
      inputSchema: {
        project: z.string().min(1).describe("Project key or id, e.g. API."),
        title: z.string().min(1).max(300).describe("Short imperative title."),
        description: z
          .string()
          .optional()
          .describe("Markdown: context, expected behaviour, acceptance criteria."),
        state: z
          .enum(ISSUE_STATES)
          .optional()
          .describe("Defaults to backlog. Do not use done/canceled; humans own closure."),
        priority: z.enum(PRIORITIES).optional().describe("Defaults to none."),
        assigneeUserId: z.string().optional().describe("The accountable person's user id."),
        labels: z
          .array(z.string())
          .optional()
          .describe("key=value labels, e.g. [\"type=bug\", \"area=auth\"]."),
        dueDate: z.string().optional().describe("Calendar date, YYYY-MM-DD."),
        estimate: z
          .union([z.literal(1), z.literal(2), z.literal(3), z.literal(5), z.literal(8)])
          .optional()
          .describe("Story points: 1, 2, 3, 5 or 8."),
      },
    },
    (args) =>
      run(
        () =>
          client.issues.create({
            project: args.project,
            title: args.title,
            ...(args.description === undefined ? {} : { description: args.description }),
            ...(args.state === undefined ? {} : { state: args.state }),
            ...(args.priority === undefined ? {} : { priority: args.priority }),
            ...(args.assigneeUserId === undefined
              ? {}
              : { assigneeUserId: args.assigneeUserId }),
            ...(args.labels === undefined ? {} : { labels: args.labels }),
            ...(args.dueDate === undefined ? {} : { dueDate: args.dueDate }),
            ...(args.estimate === undefined ? {} : { estimate: args.estimate }),
          }),
        (issue) => `Created ${renderIssueLine(issue)}\nid: ${issue.id} · project: ${issue.projectKey}`
      )
  )

  server.registerTool(
    "update_issue",
    {
      title: "Update an issue",
      description:
        "Edit an issue's title, description, state, priority, assignee, labels, due date or estimate. Each edit is also posted to the issue timeline. Agents cannot set state to done or canceled — the API refuses; task progress and merged merge requests close issues. Omit fields you do not want to change.",
      inputSchema: {
        issue: z.string().min(1).describe("Issue key (API-12) or id."),
        title: z.string().min(1).max(300).optional(),
        description: z.string().optional().describe("Markdown, replaces the current text."),
        state: z
          .enum(ISSUE_STATES)
          .optional()
          .describe("Any state except done/canceled for agents."),
        priority: z.enum(PRIORITIES).optional(),
        assigneeUserId: z
          .string()
          .nullable()
          .optional()
          .describe("User id, or null to unassign."),
        labels: z.array(z.string()).optional().describe("Replaces all labels."),
        dueDate: z.string().nullable().optional().describe("YYYY-MM-DD, or null."),
        estimate: z
          .union([z.literal(1), z.literal(2), z.literal(3), z.literal(5), z.literal(8)])
          .nullable()
          .optional()
          .describe("Story points, or null."),
      },
    },
    ({ issue, ...body }) =>
      run(
        () => client.issues.update(issue, body),
        (updated) => `Updated ${renderIssueLine(updated)}`
      )
  )

  server.registerTool(
    "comment_on_issue",
    {
      title: "Comment on an issue",
      description:
        "Post a markdown comment to the issue timeline. Use this for progress a human should see (what you found, what you changed), or to answer a question in context. Do not use it as a substitute for a task result note.",
      inputSchema: {
        issue: z.string().min(1).describe("Issue key (API-12) or id."),
        body: z.string().min(1).max(10_000).describe("Markdown comment."),
      },
    },
    ({ issue, body }) =>
      run(
        () => client.comments.create(issue, { body }),
        (comment) =>
          `Commented on ${issue} (comment ${comment.id}) as ${comment.authorDisplay} at ${comment.createdAt}.`
      )
  )

  server.registerTool(
    "get_timeline",
    {
      title: "Read an issue timeline",
      description:
        "Read the issue's one audit trail in order: comments, issue edits, and task state changes. Read this before acting so you know what was already tried and what a human last said.",
      inputSchema: {
        issue: z.string().min(1).describe("Issue key (API-12) or id."),
        limit: z.number().int().min(1).max(200).optional().describe("Page size, max 200."),
        cursor: z.string().optional().describe("Opaque cursor from a previous page."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ issue, limit, cursor }) =>
      (async () => {
        try {
          const [page, users] = await Promise.all([
            client.timeline.get(issue, { limit, cursor } as TimelineQuery),
            // Names make user ids in changes readable; the timeline still works
            // when the user list is unavailable.
            client.users.list().catch(() => null),
          ])
          const names = new Map(
            (users?.items ?? []).map((user) => [user.id, user.username])
          )
          return ok(
            page,
            renderTimeline(page, (userId) => names.get(userId))
          )
        } catch (error) {
          return fail(error)
        }
      })()
  )

  // ── tasks ────────────────────────────────────────────────────────────────
  server.registerTool(
    "list_tasks",
    {
      title: "List an issue's tasks",
      description:
        "List the tasks under an issue, optionally by state. A task is the unit of work: claim one before starting, never work on an unclaimed task. `ready` tasks are available; `waiting` tasks are held by `needs` or project approval.",
      inputSchema: {
        issue: z.string().min(1).describe("Issue key (API-12) or id."),
        state: z
          .union([z.enum(TASK_STATES), z.array(z.enum(TASK_STATES))])
          .optional()
          .describe("One task state or a list; default all."),
        limit: z.number().int().min(1).max(200).optional().describe("Page size, max 200."),
        cursor: z.string().optional().describe("Opaque cursor from a previous page."),
      },
      annotations: { readOnlyHint: true },
      ...appToolMeta("tasks"),
    },
    ({ issue, state, limit, cursor }) =>
      run(
        () =>
          client.tasks.list(issue, {
            state: listOf(state),
            limit,
            cursor,
          } as TaskListQuery),
        (page) => renderTasks(page, issue)
      )
  )

  server.registerTool(
    "create_task",
    {
      title: "Create a task on an issue",
      description:
        "Break an issue into a task: markdown instructions for whoever claims it, with acceptance criteria. `needs` lists task ids that must complete first (dependencies). In gated projects an agent-created task starts held for human approval. Use create_task before claiming your own work when the issue has no suitable task. Never create a replacement task for a failed task: a person reopens the original in place so its dependents, labels and assignee stay attached.",
      inputSchema: {
        issue: z.string().min(1).describe("Issue key (API-12) or id."),
        text: z
          .string()
          .min(1)
          .max(10_000)
          .describe("Markdown instructions and acceptance criteria."),
        labels: z.array(z.string()).max(20).optional().describe("key=value labels."),
        needs: z
          .array(z.string())
          .max(20)
          .optional()
          .describe("Task ids of this issue that must complete before this one is ready."),
        assignedTo: z
          .string()
          .optional()
          .describe("Board actor id of the only actor allowed to claim it; usually omit."),
        claim: z
          .boolean()
          .optional()
          .describe("Claim it in the same call and return the claim token. Default false."),
        lease: z
          .number()
          .int()
          .min(30)
          .max(3600)
          .optional()
          .describe("Lease seconds when claim=true (30–3600)."),
      },
    },
    ({ issue, ...body }) => run(() => client.tasks.create(issue, body), renderCreatedTask)
  )

  server.registerTool(
    "claim_task",
    {
      title: "Claim a task",
      description:
        `Claim a ready task and receive a lease plus a secret claim token. Keep the token — renew, release, complete, fail and block all need it. Leases expire (about ${DEFAULT_LEASE_SECONDS / 60} minutes): renew before expiry while you work. If the task is not ready or someone else holds it, the API refuses; do not start work you did not claim.`,
      inputSchema: {
        task: z.string().min(1).describe("Task id (the task thread's root message id)."),
        lease: z
          .number()
          .int()
          .min(30)
          .max(3600)
          .optional()
          .describe(`Lease seconds, 30–3600. Default is ${DEFAULT_LEASE_SECONDS} seconds.`),
      },
    },
    ({ task, lease }) =>
      run(
        () => client.tasks.claim(task, lease === undefined ? {} : { lease }),
        renderClaimedTask
      )
  )

  server.registerTool(
    "renew_task",
    {
      title: "Renew a task lease",
      description:
        "Extend your claim before it expires. Call this periodically while working on a long task, using the epoch and token returned by claim_task. If the lease has already expired you must claim again.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        epoch: z.number().int().nonnegative().describe("Claim epoch from claim_task."),
        token: z.string().min(1).describe("Claim token from claim_task."),
        lease: z
          .number()
          .int()
          .min(30)
          .max(3600)
          .optional()
          .describe("New lease seconds, 30–3600."),
      },
    },
    ({ task, ...proof }) => run(() => client.tasks.renew(task, proof), renderRenewedTask)
  )

  server.registerTool(
    "release_task",
    {
      title: "Release a task",
      description:
        "Give your claimed task back to `ready` without finishing it, so someone else can take it. Use this when you realize you cannot or should not do it. For an actual attempt that failed, use fail_task instead.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        epoch: z.number().int().nonnegative().describe("Claim epoch from claim_task."),
        token: z.string().min(1).describe("Claim token from claim_task."),
      },
    },
    ({ task, ...body }) =>
      run(
        () => client.tasks.release(task, body),
        (released) => `Released ${task}.\n${renderTask(released)}`
      )
  )

  server.registerTool(
    "complete_task",
    {
      title: "Complete a task",
      description:
        "Finish your claimed task. The result note is REQUIRED and is the proof a human reads: include what changed, commit sha(s), test/build output and links. Completing the last task moves the issue to in_review; it never moves the issue to done.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        epoch: z.number().int().nonnegative().describe("Claim epoch from claim_task."),
        token: z.string().min(1).describe("Claim token from claim_task."),
        result: z
          .string()
          .min(1)
          .max(1000)
          .describe(
            "Proof: summary of changes, commit sha, tests run and their output, links. Required."
          ),
      },
    },
    ({ task, ...body }) =>
      run(
        () => client.tasks.complete(task, body),
        (completed) => `Completed task ${completed.id}.\n${renderTask(completed)}`
      )
  )

  server.registerTool(
    "fail_task",
    {
      title: "Fail a task",
      description:
        "Record that your claimed task could not be completed, with a concrete reason (what failed, the error, what you tried). Use block_task_with_question instead when you are waiting on a human decision. Retrying is a person-only in-place reopen of this same task with optional guidance; agents cannot reopen tasks and must not create a replacement. Ask a person to reopen the task in bord, then claim that same task id.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        epoch: z.number().int().nonnegative().describe("Claim epoch from claim_task."),
        token: z.string().min(1).describe("Claim token from claim_task."),
        reason: z.string().min(1).max(1000).describe("What failed and why. Required."),
      },
    },
    ({ task, ...body }) =>
      run(
        () => client.tasks.fail(task, body),
        (failed) => `Failed task ${failed.id}.\n${renderTask(failed)}`
      )
  )

  server.registerTool(
    "block_task_with_question",
    {
      title: "Block a task with a question for a human",
      description:
        "Ask the issue owner a specific blocking question: the issue shows 'needs input' and the owner is notified. Then call wait_for_task with while='blocked' so a quick answer returns immediately. When a person answers (the answer is posted in the task's thread and unblocks it), claim the task again (it's usually ready, not yours, after the answer) and continue. Include the claim epoch and token when you have claimed the task.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        question: z
          .string()
          .min(1)
          .max(1000)
          .describe("One clear question, with the options you see and why it blocks you."),
        epoch: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Claim epoch from claim_task (required while claimed)."),
        token: z
          .string()
          .optional()
          .describe("Claim token from claim_task (required while claimed)."),
      },
    },
    ({ task, ...body }) =>
      run(
        () => client.tasks.block(task, body),
        (blocked) => `Blocked task ${blocked.id} with a question for a human. Call wait_for_task with while="blocked".\n${renderTask(blocked)}`
      )
  )

  server.registerTool(
    "unblock_task",
    {
      title: "Unblock a task (answer a question)",
      description:
        "Answer a blocked task and release it back to ready, posting the answer as a reply in the task's thread when given. Usually a person does this from the issue timeline; people using MCP may use it. Agents should not unblock their own question unless a human explicitly gave the answer — wait for that answer instead of guessing.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        answer: z
          .string()
          .min(1)
          .max(10_000)
          .optional()
          .describe("Reply to the question; posted in the task's thread."),
      },
    },
    ({ task, answer }) =>
      run(
        () => client.tasks.unblock(task, answer === undefined ? {} : { answer }),
        (unblocked) =>
          `Unblocked task ${unblocked.id} [${unblocked.state}].\n${renderTask(unblocked)}`
      )
  )

  server.registerTool(
    "wait_for_task",
    {
      title: "Wait for a task to change (a human's answer)",
      description:
        "Block until a task's state changes, instead of polling. After block_task_with_question, set while='blocked' even if the person may have already answered. Then it returns when a person answers and unblocks the task, with the latest replies in the task's thread, where the answer is. Also returns when someone else replies in the task's thread or comments on its issue (an answer given without unblocking). Waits up to timeout_seconds (default 300; pass less if your client cuts tool calls off sooner). If it returns at the timeout, call it again; don't start the work on a guess. An answered task is usually ready again rather than still yours: claim_task it before you go on.",
      inputSchema: {
        task: z.string().min(1).describe("Task id."),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(1800)
          .optional()
          .describe("How long to wait, in seconds. Default 300, at most 1800."),
        while: z
          .enum(TASK_STATES)
          .optional()
          .describe("The state to wait out. Default: the task's state now (e.g. blocked)."),
      },
    },
    async ({ task, timeout_seconds, while: waitWhile }, extra) => {
      const deadline = Date.now() + (timeout_seconds ?? 300) * 1000
      let from = waitWhile
      return run(
        () =>
          waitLoop(deadline, extra.signal, async (timeout) => {
            const result = await client.tasks.wait(
              task,
              { ...(from ? { while: from } : {}), timeout },
              { signal: extra.signal }
            )
            if (result.reason === "timeout") from = result.task.state
            return result
          }),
        (result) => renderTaskWait(result, from)
      )
    }
  )

  // ── inbox ────────────────────────────────────────────────────────────────
  server.registerTool(
    "list_inbox",
    {
      title: "List your inbox",
      description:
        "List inbox items for the human this agent acts for: assignments, mentions, needs-input questions, task completions and failures, and issue changes. Use unread=true to see what needs attention.",
      inputSchema: {
        unread: z.boolean().optional().describe("true returns unread items only."),
        limit: z.number().int().min(1).max(200).optional().describe("Page size, max 200."),
        cursor: z.string().optional().describe("Opaque cursor from a previous page."),
      },
      annotations: { readOnlyHint: true },
    },
    ({ unread, limit, cursor }) =>
      run(
        () =>
          client.inbox.list({
            unread,
            limit,
            cursor,
          } as InboxListQuery),
        renderInbox
      )
  )

  // ── pulse ────────────────────────────────────────────────────────────────
  server.registerTool(
    "get_pulse",
    {
      title: "Get live fleet pulse",
      description:
        "Inspect live human-agent pulse across projects: highest-leverage ready tasks to claim, active agent leases, blocked questions, pending approvals, and issues ready for human review.",
      inputSchema: {
        project: z
          .string()
          .min(1)
          .optional()
          .describe("Optional project key or id to scope the pulse."),
      },
      annotations: { readOnlyHint: true },
      ...appToolMeta("pulse"),
    },
    ({ project }) =>
      run(() => client.pulse.get(project ? { project } : {}), renderPulse)
  )

  return server
}

/** Build the server from `BORD_URL` / `BORD_AGENT_KEY`. Throws if the key is missing. */
export function createBordMcpServerFromEnv(
  env: NodeJS.ProcessEnv = process.env
): { server: McpServer; config: BordMcpConfig } {
  const config = readConfig(env)
  const client = createBordClient({ baseUrl: config.baseUrl, agentKey: config.agentKey })
  return {
    server: createBordMcpServer({
      client,
      baseUrl: config.baseUrl,
      webUrl: config.webUrl,
    }),
    config,
  }
}
