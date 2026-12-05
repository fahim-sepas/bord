import type { Command } from "../args.ts"
import { argBool } from "../args.ts"
import { formatProjects, plural } from "../output.ts"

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
]
