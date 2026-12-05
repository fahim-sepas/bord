import type { Command } from "../args.ts"
import { formatMe } from "../output.ts"

export const metaCommands: Command[] = [
  {
    path: ["me"],
    summary: "Show who you act as, and the person behind it",
    details: [
      'With an agent key this prints the agent and its owner (e.g. "claude via ronin");\nwith BORD_USER or --as-user it prints that person. Use it to check which key a shell has.',
    ],
    examples: ["bord me", "BORD_AGENT_KEY=bord_ak_… bord me --json"],
    run: async (ctx) => {
      const me = await ctx.client.me()
      if (ctx.json) {
        ctx.out(JSON.stringify(me, null, 2))
        return
      }

      let projectName: string | undefined
      if (me.projectScope) {
        try {
          const projects = await ctx.client.projects.list()
          projectName = projects.items.find(
            (project) => project.id === me.projectScope
          )?.key
        } catch {
          // The scope id is enough if projects can't be read.
        }
      }
      ctx.out(formatMe(me, projectName))
    },
  },
]
