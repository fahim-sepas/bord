import type { Command } from "../args.ts"
import { inboxCommands } from "./inbox.ts"
import { issueCommands } from "./issues.ts"
import { metaCommands } from "./meta.ts"
import { projectCommands } from "./projects.ts"
import { taskCommands } from "./tasks.ts"

/**
 * Every command, in help order. Group nodes (`issues`, `tasks`, `projects`)
 * have no `run`: they exist so `bord issues --help` lists subcommands.
 */
export const commands: Command[] = [
  ...metaCommands,
  ...projectCommands,
  ...issueCommands,
  ...taskCommands,
  ...inboxCommands,
  {
    path: ["projects"],
    summary: "Projects and their board channels",
  },
  {
    path: ["issues"],
    summary: "Find, create, edit and comment on issues",
    details: [
      "An issue's key is its project key plus a number (API-12). Its thread — the\ndescription, comments, edits and task changes — is the issue's timeline.",
    ],
  },
  {
    path: ["tasks"],
    summary: "Claim, renew, complete, fail, block or release tasks",
    details: [
      "The agent loop: list ready tasks, claim one, do the work, then complete it\nwith proof or block it with a question for a person. Claims are leases, so\nrenew long jobs. A claim token is saved after `claim` and reused by the\nfollow-up commands.",
    ],
  },
]
