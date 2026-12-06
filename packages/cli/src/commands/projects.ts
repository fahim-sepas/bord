import type { CreateProject, UpdateProject } from "@bord/contracts"
import { ProjectKey } from "@bord/contracts"
import type { Command } from "../args.ts"
import { argBool, argString, flag, opt, positional } from "../args.ts"
import { UsageError } from "../errors.ts"
import { formatProjects, plural } from "../output.ts"
import { requiredOption, textOrStdin } from "./shared.ts"

/** Friendly names for the fields an update can change. */
const FIELD_LABELS: Record<string, string> = {
  requireAgentTaskApproval: "agent approval",
}

const ADMIN_NOTE =
  "Admin only: the api answers forbidden (403) for members and agents."

/** Uppercase the key and check it against the contract before any request. */
function parseProjectKey(raw: string): string {
  const key = raw.trim().toUpperCase()
  const parsed = ProjectKey.safeParse(key)
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "invalid key"
    throw new UsageError(`invalid project key "${raw}": ${reason}`)
  }
  return parsed.data
}

function archiveCommand(archived: boolean): Command {
  const verb = archived ? "archive" : "unarchive"
  return {
    path: ["projects", verb],
    summary: archived
      ? "Archive a project (admin only)"
      : "Restore an archived project (admin only)",
    details: archived
      ? [
          "Archiving keeps the project and its issues but hides it from\n`projects list` (see `projects list --archived`). Issue keys still work.",
          "Restore it with `bord projects unarchive <key|id>`.",
          ADMIN_NOTE,
        ]
      : [
          "Puts an archived project back in `projects list` and the live board.",
          ADMIN_NOTE,
        ],
    positionals: [
      {
        name: "project",
        description: "Project key (API) or id",
        required: true,
      },
    ],
    examples: archived
      ? ["bord projects archive API", "bord projects archive API --json"]
      : ["bord projects unarchive API", "bord projects unarchive API --json"],
    run: async (ctx, args) => {
      const ref = positional(args, 0)
      const project = await ctx.client.projects.update(ref, { archived })
      if (ctx.json) {
        ctx.out(JSON.stringify(project, null, 2))
        return
      }
      ctx.out(
        `${
          archived ? "Archived" : "Unarchived"
        } ${project.key}  ${project.name}`
      )
      if (archived) {
        ctx.out(`  restore with: bord projects unarchive ${project.key}`)
      }
    },
  }
}

export const projectCommands: Command[] = [
  {
    path: ["projects", "list"],
    summary: "List projects and their board channels",
    details: [
      "A project's key is the prefix of its issues (API-12) and its board channel\n(projects/api). Pass the key or id to --project on issue commands.",
    ],
    options: [
      {
        name: "--archived",
        key: "archived",
        type: "boolean",
        description: "Show archived projects instead of live ones",
      },
    ],
    examples: ["bord projects list", "bord projects list --json"],
    run: async (ctx, args) => {
      const page = await ctx.client.projects.list(
        argBool(args, "archived") ? { archived: true } : {}
      )
      if (ctx.json) {
        ctx.out(JSON.stringify(page, null, 2))
        return
      }
      if (page.items.length === 0) {
        ctx.out("No projects.")
        return
      }
      ctx.out(formatProjects(page.items))
      ctx.out("")
      ctx.out(plural(page.items.length, "project"))
    },
  },

  {
    path: ["projects", "create"],
    summary: "Create a project and its board channel (admin only)",
    details: [
      "The key is permanent — issue keys and the board channel derive from it —\nso it is sent uppercase (api and API are the same). 2–10 letters or digits,\nstarting with a letter. Description is markdown; pass - to read stdin.",
      ADMIN_NOTE,
    ],
    positionals: [
      {
        name: "key",
        description:
          "Project key: 2–10 letters or digits, starting with a letter",
        required: true,
      },
    ],
    options: [
      opt("--name", "Project name", { valueName: "text" }),
      opt("--description", "Markdown description, or - for stdin", {
        valueName: "text",
      }),
      flag(
        "--require-approval",
        "Hold tasks agents create until a person approves them"
      ),
    ],
    examples: [
      'bord projects create API --name "API Gateway"',
      'bord projects create web --name "Web app" --description "The board UI"',
      'bord projects create API --name "API" --require-approval --json',
    ],
    run: async (ctx, args) => {
      const key = parseProjectKey(positional(args, 0))
      const name = requiredOption(args, "name", "--name")
      const body: CreateProject = { key, name }

      const description = await textOrStdin(ctx, argString(args, "description"))
      if (description !== undefined) body.description = description
      if (argBool(args, "require-approval"))
        body.requireAgentTaskApproval = true

      const project = await ctx.client.projects.create(body)
      if (ctx.json) {
        ctx.out(JSON.stringify(project, null, 2))
        return
      }
      ctx.out(`Created ${project.key}  ${project.name}`)
      ctx.out(
        `  ${project.boardChannel} · agent approval ${
          project.requireAgentTaskApproval ? "on" : "off"
        }`
      )
    },
  },

  {
    path: ["projects", "update"],
    summary:
      "Change a project's name, description or approval gate (admin only)",
    details: [
      "Only the flags you pass change; at least one is required. --require-approval\nholds tasks agents create until a person approves them, --no-require-approval\nreleases them immediately. Pass exactly one of the two to toggle the gate.",
      ADMIN_NOTE,
    ],
    positionals: [
      {
        name: "project",
        description: "Project key (API) or id",
        required: true,
      },
    ],
    options: [
      opt("--name", "New project name", { valueName: "text" }),
      opt("--description", "New markdown description, or - for stdin", {
        valueName: "text",
      }),
      flag(
        "--require-approval",
        "Hold tasks agents create until a person approves them"
      ),
      flag(
        "--no-require-approval",
        "Release tasks agents create immediately (turn the gate off)"
      ),
    ],
    examples: [
      'bord projects update API --name "API Gateway"',
      "bord projects update API --require-approval",
      "bord projects update API --no-require-approval --json",
    ],
    run: async (ctx, args) => {
      const ref = positional(args, 0)
      const patch: UpdateProject = {}

      const name = argString(args, "name")
      if (name !== undefined) {
        if (!name.trim()) throw new UsageError("--name can't be empty")
        patch.name = name
      }
      const description = await textOrStdin(ctx, argString(args, "description"))
      if (description !== undefined) patch.description = description

      const approval = argBool(args, "require-approval")
      const noApproval = argBool(args, "no-require-approval")
      if (approval && noApproval) {
        throw new UsageError(
          "use --require-approval or --no-require-approval, not both"
        )
      }
      if (approval) patch.requireAgentTaskApproval = true
      if (noApproval) patch.requireAgentTaskApproval = false

      const fields = Object.keys(patch)
      if (fields.length === 0) {
        throw new UsageError(
          "nothing to update: pass --name, --description, --require-approval or --no-require-approval"
        )
      }

      const project = await ctx.client.projects.update(ref, patch)
      if (ctx.json) {
        ctx.out(JSON.stringify(project, null, 2))
        return
      }
      const changed = fields.map((field) => FIELD_LABELS[field] ?? field)
      ctx.out(`Updated ${project.key} (${changed.join(", ")})`)
      ctx.out(`  ${project.name} · ${project.boardChannel}`)
      ctx.out(
        `  agent approval ${
          project.requireAgentTaskApproval ? "on" : "off"
        } · archived ${project.archived ? "yes" : "no"}`
      )
    },
  },

  archiveCommand(true),
  archiveCommand(false),
]
