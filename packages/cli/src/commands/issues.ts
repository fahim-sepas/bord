import type {
  CreateIssue,
  IssueListQuery,
  IssueRelation,
  Priority,
  Task,
  TimelineEntry,
  UpdateIssue,
} from "@bord/contracts"
import type { Command } from "../args.ts"
import {
  argBool,
  argCsv,
  argInteger,
  argString,
  argStrings,
  flag,
  opt,
  positional,
  positionalText,
} from "../args.ts"
import { nameLookup } from "../context.ts"
import { isNotImplemented, UsageError } from "../errors.ts"
import {
  formatIssueDetail,
  formatIssueTable,
  formatTimeline,
  plural,
} from "../output.ts"
import { requiredOption, textOrStdin } from "./shared.ts"

const ESTIMATES = [1, 2, 3, 5, 8] as const

/** Friendly names for the fields an update can change. */
const FIELD_LABELS: Record<string, string> = {
  assigneeUserId: "assignee",
  dueDate: "due",
}

type PageResult<T> = { items: T[]; nextCursor: string | null }

/** A 501 section becomes "not implemented"; any other failure is real. */
function takePage<T>(
  result: PromiseSettledResult<PageResult<T>>,
  name: string,
  unavailable: string[]
): PageResult<T> | null {
  if (result.status === "fulfilled") return result.value
  if (isNotImplemented(result.reason)) {
    unavailable.push(name)
    return null
  }
  throw result.reason
}

function parseEstimate(raw: string | undefined): 1 | 2 | 3 | 5 | 8 | null {
  if (raw === undefined) return null
  if (raw === "none") return null
  const value = Number(raw)
  if (!ESTIMATES.includes(value as (typeof ESTIMATES)[number])) {
    throw new UsageError(
      `--estimate must be one of ${ESTIMATES.join(", ")}, or "none"`
    )
  }
  return value as 1 | 2 | 3 | 5 | 8
}

export const issueCommands: Command[] = [
  {
    path: ["issues", "list"],
    summary: "List and filter issues",
    details: [
      "Filters combine (AND). Lists accept commas: --state todo,in_progress.\n--label is repeatable and every label must match. Use --assignee me to find\nyour own work, or --assignee none for unassigned issues.",
      "Default sort is newest updates first. The footer prints a cursor when there\nis another page: pass it back with --cursor.",
    ],
    options: [
      opt("--project", "Project key or id (comma-separated for several)", {
        valueName: "key",
        multiple: true,
      }),
      opt("--state", "backlog,todo,in_progress,in_review,done,canceled", {
        valueName: "states",
        multiple: true,
      }),
      opt("--assignee", "Username, user id, me, or none", {
        valueName: "user",
        multiple: true,
      }),
      opt("--label", "k=v; repeatable, all must match", {
        valueName: "label",
        multiple: true,
      }),
      opt("--priority", "urgent,high,medium,low,none", {
        valueName: "priorities",
        multiple: true,
      }),
      opt("--q", "Full-text search over title and description", {
        valueName: "text",
      }),
      flag(
        "--needs-input",
        "Only issues where an agent is waiting on a person"
      ),
      flag("--archived", "Archived issues instead of live ones"),
      opt(
        "--sort",
        "updated_desc (default), created_desc, created_asc, priority, due_date, manual (the board's order)",
        {
          valueName: "order",
        }
      ),
      opt("--limit", "Page size, 1–200", { valueName: "n" }),
      opt("--cursor", "Cursor from a previous page", { valueName: "cursor" }),
    ],
    examples: [
      "bord issues list --project API --state todo,in_progress",
      "bord issues list --assignee me --label area=auth",
      'bord issues list --q "kanban" --json',
    ],
    run: async (ctx, args) => {
      const query: IssueListQuery = {}
      const project = argCsv(args, "project")
      if (project.length > 0) query.project = project
      const state = argCsv(args, "state")
      if (state.length > 0) query.state = state as IssueListQuery["state"]
      const assignee = argCsv(args, "assignee")
      if (assignee.length > 0) query.assignee = assignee
      const label = argStrings(args, "label")
      if (label.length > 0) query.label = label
      const priority = argCsv(args, "priority")
      if (priority.length > 0) query.priority = priority as Priority[]
      const q = argString(args, "q")
      if (q !== undefined && q !== "") query.q = q
      if (argBool(args, "needs-input")) query.needsInput = true
      if (argBool(args, "archived")) query.archived = true
      const sort = argString(args, "sort")
      if (sort !== undefined && sort !== "") {
        query.sort = sort as IssueListQuery["sort"]
      }
      const limit = argInteger(args, "limit", "--limit")
      if (limit !== undefined) query.limit = limit
      const cursor = argString(args, "cursor")
      if (cursor !== undefined && cursor !== "") query.cursor = cursor

      const page = await ctx.client.issues.list(query)
      if (ctx.json) {
        ctx.out(JSON.stringify(page, null, 2))
        return
      }
      if (page.items.length === 0) {
        ctx.out("No issues match.")
        return
      }
      const directory = await ctx.users()
      ctx.out(formatIssueTable(page.items, nameLookup(directory)))
      ctx.out("")
      const needsInput = page.items.filter((issue) => issue.needsInput).length
      const notes = [plural(page.items.length, "issue")]
      if (needsInput > 0) notes.push(`${needsInput} need input (!)`)
      ctx.out(notes.join(" · "))
      if (page.nextCursor) {
        ctx.out(`next page: --cursor ${page.nextCursor}`)
      }
    },
  },

  {
    path: ["issues", "show"],
    summary: "Show one issue with relations, tasks and the latest timeline",
    details: [
      "The issue reference is its key (API-12) or its id. Sections answered with\n501 (not implemented on this server yet) are marked as such; the rest still\nprints, so this is safe on a partially deployed api.",
    ],
    positionals: [
      {
        name: "issue",
        description: "Issue key (API-12) or id",
        required: true,
      },
    ],
    options: [
      opt(
        "--timeline",
        "How many recent timeline entries to show (default 10)",
        {
          valueName: "n",
        }
      ),
    ],
    examples: [
      "bord issues show API-12",
      "bord issues show API-12 --timeline 3 --json",
    ],
    run: async (ctx, args) => {
      const ref = positional(args, 0)
      const count = argInteger(args, "timeline", "--timeline") ?? 10
      if (count < 1) throw new UsageError("--timeline must be at least 1")

      const issue = await ctx.client.issues.get(ref)
      const [relationsResult, tasksResult, timelineResult] =
        await Promise.allSettled([
          ctx.client.relations.list(ref),
          ctx.client.tasks.list(ref),
          ctx.client.timeline.get(ref, { limit: 200 }),
        ])

      const unavailable: string[] = []
      const relations = takePage(relationsResult, "relations", unavailable)
      const tasks = takePage(tasksResult, "tasks", unavailable)
      const timeline = takePage(timelineResult, "timeline", unavailable)
      const recentTimeline = timeline?.items.slice(-count) ?? []

      if (ctx.json) {
        const payload: Record<string, unknown> = { issue }
        if (relations) payload["relations"] = relations.items
        if (tasks) payload["tasks"] = tasks.items
        if (timeline) payload["timeline"] = recentTimeline
        if (unavailable.length > 0) payload["notImplemented"] = unavailable
        ctx.out(JSON.stringify(payload, null, 2))
        return
      }

      const directory = await ctx.users()
      ctx.out(
        formatIssueDetail(issue, nameLookup(directory), {
          relations: relations?.items ?? ([] as IssueRelation[]),
          tasks: tasks?.items ?? ([] as Task[]),
          timeline: recentTimeline as TimelineEntry[],
          unavailable,
        })
      )
      if (timeline?.nextCursor) {
        ctx.out("")
        ctx.out(
          `(timeline: showing the last ${recentTimeline.length} of 200 loaded entries; more history exists)`
        )
      }
    },
  },

  {
    path: ["issues", "timeline"],
    summary: "Show an issue's timeline: comments, edits and task changes",
    details: [
      "The timeline is the issue's board thread merged with its tasks' state\nchanges, oldest first. System entries (derived state, board's own task\nevents) are shown as \"bord\". Use --json for the raw page.",
    ],
    positionals: [
      {
        name: "issue",
        description: "Issue key (API-12) or id",
        required: true,
      },
    ],
    options: [
      opt("--limit", "Page size, 1–200 (default 100)", { valueName: "n" }),
      opt("--cursor", "Cursor from a previous page", { valueName: "cursor" }),
    ],
    examples: [
      "bord issues timeline API-12",
      "bord issues timeline API-12 --limit 20 --json",
    ],
    run: async (ctx, args) => {
      const ref = positional(args, 0)
      const query: { limit?: number; cursor?: string } = {}
      const limit = argInteger(args, "limit", "--limit")
      if (limit !== undefined) query.limit = limit
      const cursor = argString(args, "cursor")
      if (cursor !== undefined && cursor !== "") query.cursor = cursor

      const page = await ctx.client.timeline.get(ref, query)
      if (ctx.json) {
        ctx.out(JSON.stringify(page, null, 2))
        return
      }
      if (page.items.length === 0) {
        ctx.out("No timeline entries.")
        return
      }
      const directory = await ctx.users()
      ctx.out(formatTimeline(page.items, nameLookup(directory)))
      if (page.nextCursor) {
        ctx.out("")
        ctx.out(`next page: --cursor ${page.nextCursor}`)
      }
    },
  },

  {
    path: ["issues", "create"],
    summary: "Create an issue and its board thread",
    details: [
      "The project accepts a key (API) or an id. Description is markdown; pass\n--description - to read it from stdin. --label is repeatable.\nAgents may create issues, but cannot move them to done/canceled.",
    ],
    options: [
      opt("--project", "Project key or id", {
        valueName: "key",
        short: "p",
      }),
      opt("--title", "Issue title", { valueName: "text", short: "t" }),
      opt("--description", "Markdown body, or - for stdin", {
        valueName: "text",
      }),
      opt("--state", "Initial state (default backlog)", { valueName: "state" }),
      opt("--priority", "Default none", { valueName: "priority" }),
      opt("--assignee", "Username, user id, me, or none", {
        valueName: "user",
      }),
      opt("--label", "k=v; repeatable", {
        valueName: "label",
        multiple: true,
      }),
      opt("--estimate", "Story points: 1, 2, 3, 5, or 8", {
        valueName: "points",
      }),
      opt("--due", "Due date, YYYY-MM-DD", { valueName: "date" }),
    ],
    examples: [
      'bord issues create --project API --title "Post edits to the thread" --priority high',
      'bord issues create -p API -t "Fix login" --label type=bug --label area=auth',
      'echo "## Context\\n…" | bord issues create -p API -t "Spec" --description -',
    ],
    run: async (ctx, args) => {
      const project = requiredOption(args, "project", "--project")
      const title = requiredOption(args, "title", "--title")
      const body: CreateIssue = { project, title }

      const description = await textOrStdin(ctx, argString(args, "description"))
      if (description !== undefined) body.description = description
      const state = argString(args, "state")
      if (state !== undefined) body.state = state as CreateIssue["state"]
      const priority = argString(args, "priority")
      if (priority !== undefined) body.priority = priority as Priority
      const assignee = argString(args, "assignee")
      if (assignee !== undefined) {
        body.assigneeUserId = await ctx.resolveUserId(assignee)
      }
      const labels = argStrings(args, "label")
      if (labels.length > 0) body.labels = labels
      const estimate = parseEstimate(argString(args, "estimate"))
      if (estimate !== null) body.estimate = estimate
      const due = argString(args, "due")
      if (due !== undefined) body.dueDate = due === "none" ? null : due

      const issue = await ctx.client.issues.create(body)
      if (ctx.json) {
        ctx.out(JSON.stringify(issue, null, 2))
        return
      }
      let assigneeName = "none"
      if (issue.assigneeUserId) {
        const directory = await ctx.users()
        assigneeName = nameLookup(directory)(issue.assigneeUserId)
      }
      ctx.out(`Created ${issue.key}  ${issue.title}`)
      ctx.out(
        `  state ${issue.state} · priority ${issue.priority} · assignee ${assigneeName}`
      )
    },
  },

  {
    path: ["issues", "update"],
    summary: "Change an issue's fields",
    details: [
      "Only the flags you pass change. --label replaces the whole label list;\n--add-label appends to it instead (it reads the issue first). --assignee none\nunassigns. Agents cannot set state to done or canceled; a person must.",
    ],
    positionals: [
      {
        name: "issue",
        description: "Issue key (API-12) or id",
        required: true,
      },
    ],
    options: [
      opt("--title", "New title", { valueName: "text" }),
      opt("--description", "New markdown body, or - for stdin", {
        valueName: "text",
      }),
      opt("--state", "backlog,todo,in_progress,in_review,done,canceled", {
        valueName: "state",
      }),
      opt("--priority", "urgent,high,medium,low,none", {
        valueName: "priority",
      }),
      opt("--assignee", "Username, user id, me, or none", {
        valueName: "user",
      }),
      opt("--label", "Replace all labels (k=v; repeatable)", {
        valueName: "label",
        multiple: true,
      }),
      opt("--add-label", "Add labels, keeping the current ones", {
        valueName: "label",
        multiple: true,
      }),
      opt("--estimate", "Story points: 1, 2, 3, 5, 8, or none", {
        valueName: "points",
      }),
      opt("--due", "Due date YYYY-MM-DD, or none", { valueName: "date" }),
    ],
    examples: [
      "bord issues update API-12 --state in_progress",
      "bord issues update API-12 --assignee alice --priority urgent",
      "bord issues update API-12 --add-label area=auth",
    ],
    run: async (ctx, args) => {
      const ref = positional(args, 0)
      const patch: UpdateIssue = {}

      const title = argString(args, "title")
      if (title !== undefined) patch.title = title
      const description = await textOrStdin(ctx, argString(args, "description"))
      if (description !== undefined) patch.description = description
      const state = argString(args, "state")
      if (state !== undefined) patch.state = state as UpdateIssue["state"]
      const priority = argString(args, "priority")
      if (priority !== undefined) patch.priority = priority as Priority
      const assignee = argString(args, "assignee")
      if (assignee !== undefined) {
        patch.assigneeUserId = await ctx.resolveUserId(assignee)
      }
      const labels = argStrings(args, "label")
      const addLabels = argStrings(args, "add-label")
      if (labels.length > 0 && addLabels.length > 0) {
        throw new UsageError("use --label (replace) or --add-label, not both")
      }
      if (labels.length > 0) patch.labels = labels
      if (addLabels.length > 0) {
        const current = await ctx.client.issues.get(ref)
        patch.labels = [...new Set([...current.labels, ...addLabels])]
      }
      const estimateRaw = argString(args, "estimate")
      if (estimateRaw !== undefined) {
        patch.estimate =
          estimateRaw === "none" ? null : parseEstimate(estimateRaw)
      }
      const due = argString(args, "due")
      if (due !== undefined) patch.dueDate = due === "none" ? null : due

      const fields = Object.keys(patch)
      if (fields.length === 0) {
        throw new UsageError(
          "nothing to update: pass --state, --assignee, --priority, --title, --description, --label, --add-label, --estimate or --due"
        )
      }

      const issue = await ctx.client.issues.update(ref, patch)
      if (ctx.json) {
        ctx.out(JSON.stringify(issue, null, 2))
        return
      }
      const changed = fields.map((field) => FIELD_LABELS[field] ?? field)
      ctx.out(`Updated ${issue.key} (${changed.join(", ")})`)
      ctx.out(`  ${issue.state} · ${issue.priority} · ${issue.title}`)
    },
  },

  {
    path: ["issues", "comment"],
    summary: "Comment on an issue (a reply in its board thread)",
    details: [
      "Comments are the issue's timeline. Pass - as the text (or use --body -)\nto read markdown from stdin.",
    ],
    positionals: [
      {
        name: "issue",
        description: "Issue key (API-12) or id",
        required: true,
      },
      {
        name: "text",
        description: "Comment body in markdown (or use --body)",
        variadic: true,
      },
    ],
    options: [
      opt("--body", "Comment body, or - for stdin", { valueName: "text" }),
    ],
    examples: [
      'bord issues comment API-12 "Picked this up; PR coming today."',
      "bord issues comment API-12 - < note.md",
    ],
    run: async (ctx, args) => {
      const ref = positional(args, 0)
      const flagBody = argString(args, "body")
      const words = positionalText(args, 1)
      let body = await textOrStdin(ctx, flagBody)
      if (body === undefined || body === "") {
        body = words === "" ? undefined : words
      }
      if (body === undefined || body.trim() === "") {
        throw new UsageError(
          'missing comment text: bord issues comment API-12 "text" (or --body -)'
        )
      }

      const comment = await ctx.client.comments.create(ref, { body })
      if (ctx.json) {
        ctx.out(JSON.stringify(comment, null, 2))
        return
      }
      ctx.out(`Commented on ${ref} as ${comment.authorDisplay} (${comment.id})`)
    },
  },
]
