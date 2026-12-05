import type { InboxListQuery, MarkInboxRead } from "@bord/contracts"
import type { Command } from "../args.ts"
import {
  argBool,
  argInteger,
  argString,
  flag,
  opt,
  positional,
} from "../args.ts"
import { UsageError } from "../errors.ts"
import { formatInbox, plural } from "../output.ts"

export const inboxCommands: Command[] = [
  {
    path: ["inbox"],
    summary: "List your inbox (newest first)",
    details: [
      "Inbox items are per person: assignments, mentions, watched-issue changes,\nagent questions (needs_input), and task results. An agent key reads its\nowner's inbox. Mark items read with: bord inbox read <id>.",
    ],
    options: [
      flag("--unread", "Unread items only"),
      opt("--limit", "Page size, 1–200", { valueName: "n" }),
      opt("--cursor", "Cursor from a previous page", { valueName: "cursor" }),
    ],
    examples: ["bord inbox", "bord inbox --unread", "bord inbox --json"],
    run: async (ctx, args) => {
      const query: InboxListQuery = {}
      if (argBool(args, "unread")) query.unread = true
      const limit = argInteger(args, "limit", "--limit")
      if (limit !== undefined) query.limit = limit
      const cursor = argString(args, "cursor")
      if (cursor !== undefined && cursor !== "") query.cursor = cursor

      const page = await ctx.client.inbox.list(query)
      if (ctx.json) {
        ctx.out(JSON.stringify(page, null, 2))
        return
      }
      if (page.items.length === 0) {
        ctx.out("Inbox empty.")
        return
      }
      ctx.out(formatInbox(page.items))
      ctx.out("")
      const unread = page.items.filter((item) => item.readAt === null).length
      ctx.out(
        `${plural(page.items.length, "item")}${unread > 0 ? ` · ${unread} unread` : ""}`
      )
      if (page.nextCursor) {
        ctx.out(`next page: --cursor ${page.nextCursor}`)
      }
    },
  },

  {
    path: ["inbox", "read"],
    summary: "Mark inbox items read (or unread)",
    details: [
      "Pass one or more item ids, or --all for the whole inbox. --unread marks\nthem unread again. An agent key marks its owner's items.",
    ],
    positionals: [
      {
        name: "id",
        description: "Inbox item id; repeat for several",
        variadic: true,
      },
    ],
    options: [
      flag("--all", "Every item in the inbox"),
      flag("--unread", "Mark unread instead of read"),
    ],
    examples: [
      "bord inbox read 0193f0c1-…",
      "bord inbox read --all",
      "bord inbox read --all --unread",
    ],
    run: async (ctx, args) => {
      const ids = args.positionals
      const all = argBool(args, "all")
      if (ids.length > 0 && all) {
        throw new UsageError("pass item ids or --all, not both")
      }
      if (ids.length === 0 && !all) {
        throw new UsageError("nothing to mark: pass an item id or --all")
      }
      const body: MarkInboxRead = { read: !argBool(args, "unread") }
      if (ids.length > 0) body.ids = ids

      const result = await ctx.client.inbox.markRead(body)
      if (ctx.json) {
        ctx.out(JSON.stringify(result, null, 2))
        return
      }
      ctx.out(
        `${plural(result.updated, "item")} marked ${body.read ? "read" : "unread"}.`
      )
    },
  },
]
