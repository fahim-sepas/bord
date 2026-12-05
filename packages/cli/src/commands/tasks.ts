import type { BlockTask, CreateTask, TaskListQuery } from "@bord/contracts"
import type { Command, HandlerArgs, OptionSpec } from "../args.ts"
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
import type { Context } from "../context.ts"
import { CliError, UsageError } from "../errors.ts"
import {
  formatTaskTable,
  formatTimestamp,
  plural,
  taskNotes,
} from "../output.ts"
import { isClaimRace, requiredOption, textOrStdin } from "./shared.ts"

const LEASE_HELP = "30–3600 seconds (board's default is 300)"

function proofOptions(): OptionSpec[] {
  return [
    opt("--token", "Claim token (overrides the locally saved one)", {
      valueName: "token",
    }),
    opt("--epoch", "Claim epoch that goes with --token", { valueName: "n" }),
  ]
}

function parseEpoch(raw: string): number {
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0) {
    throw new UsageError("--epoch must be a non-negative whole number")
  }
  return value
}

/** `--token`/`--epoch` if given, else the claim saved by `claim`. */
function optionalProof(
  ctx: Context,
  args: HandlerArgs,
  taskId: string
): { token: string; epoch: number } | undefined {
  const token = argString(args, "token")
  const epochText = argString(args, "epoch")
  if (token !== undefined || epochText !== undefined) {
    if (!token || epochText === undefined) {
      throw new UsageError("--token and --epoch go together")
    }
    return { token, epoch: parseEpoch(epochText) }
  }
  const stored = ctx.claims.get(taskId)
  return stored ? { token: stored.token, epoch: stored.epoch } : undefined
}

function requiredProof(
  ctx: Context,
  args: HandlerArgs,
  taskId: string
): { token: string; epoch: number } {
  const proof = optionalProof(ctx, args, taskId)
  if (proof) return proof
  throw new CliError(
    `no saved claim for task ${taskId}: run "bord tasks claim ${taskId}" first, or pass --token/--epoch`
  )
}

function saveClaim(
  ctx: Context,
  taskId: string,
  claim: { token: string; epoch: number; until: string }
): void {
  try {
    ctx.claims.set(taskId, claim)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    ctx.err(
      `warning: could not save the claim (${message}); pass --token ${claim.token} --epoch ${claim.epoch} to later commands`
    )
  }
}

function printClaim(
  ctx: Context,
  taskId: string,
  claim: { epoch: number; until: string }
): void {
  ctx.out(`Claimed task ${taskId} (epoch ${claim.epoch})`)
  ctx.out(`  lease until ${formatTimestamp(claim.until)}`)
  ctx.out(`  claim saved to ${ctx.claims.file}`)
  ctx.out(`  next: bord tasks complete ${taskId} "proof: …"`)
}

/** Text from the remaining words, or stdin when the text is `-`. */
async function trailingText(
  ctx: Context,
  args: HandlerArgs,
  from: number
): Promise<string> {
  const raw = positionalText(args, from)
  if (raw === "-") return (await textOrStdin(ctx, "-")) ?? ""
  return raw
}

export const taskCommands: Command[] = [
  {
    path: ["tasks", "list"],
    summary: "List an issue's tasks",
    details: [
      "Tasks are the unit of work: claim one, do it, then complete it with proof\n(commit, test output, links) or block it with a question for a person.\nStates: waiting (a dependency isn't done), ready, claimed, blocked, completed,\nfailed, canceled.",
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
        "--state",
        "Filter: waiting,ready,claimed,blocked,completed,failed,canceled",
        {
          valueName: "states",
          multiple: true,
        }
      ),
      opt("--limit", "Page size, 1–200", { valueName: "n" }),
      opt("--cursor", "Cursor from a previous page", { valueName: "cursor" }),
    ],
    examples: [
      "bord tasks list API-12",
      "bord tasks list API-12 --state ready",
    ],
    run: async (ctx, args) => {
      const issue = positional(args, 0)
      const query: TaskListQuery = {}
      const state = argCsv(args, "state")
      if (state.length > 0) query.state = state as TaskListQuery["state"]
      const limit = argInteger(args, "limit", "--limit")
      if (limit !== undefined) query.limit = limit
      const cursor = argString(args, "cursor")
      if (cursor !== undefined && cursor !== "") query.cursor = cursor

      const page = await ctx.client.tasks.list(issue, query)
      if (ctx.json) {
        ctx.out(JSON.stringify(page, null, 2))
        return
      }
      if (page.items.length === 0) {
        ctx.out("No tasks.")
        return
      }
      ctx.out(formatTaskTable(page.items))
      const notes = taskNotes(page.items)
      if (notes.length > 0) {
        ctx.out("")
        for (const note of notes) ctx.out(note)
      }
      ctx.out("")
      ctx.out(plural(page.items.length, "task"))
      if (page.nextCursor) {
        ctx.out(`next page: --cursor ${page.nextCursor}`)
      }
    },
  },

  {
    path: ["tasks", "create"],
    summary: "Create a task on an issue",
    details: [
      'Text is the instruction for whoever claims it. --needs makes the task wait\nfor other tasks of the same issue (pass their ids). In a project with the\napproval gate on, an agent-created task is held until a person approves it:\nthe table shows "blocked (approval)" / "(approval)".',
    ],
    positionals: [
      {
        name: "issue",
        description: "Issue key (API-12) or id",
        required: true,
      },
      {
        name: "text",
        description: "What to do (markdown)",
        required: true,
        variadic: true,
      },
    ],
    options: [
      opt("--needs", "Task id this one waits for; repeatable", {
        valueName: "taskId",
        multiple: true,
      }),
      opt("--label", "k=v; repeatable", {
        valueName: "label",
        multiple: true,
      }),
      opt("--assigned-to", "Board actor id that may claim it", {
        valueName: "actor",
      }),
      flag("--claim", "Claim it in the same request"),
      opt("--lease", LEASE_HELP, { valueName: "seconds" }),
    ],
    examples: [
      'bord tasks create API-12 "Add the retry loop"',
      'bord tasks create API-12 "Write tests" --needs 1842 --needs 1843',
      'bord tasks create API-12 "Fix it" --claim --lease 600',
    ],
    run: async (ctx, args) => {
      const issue = positional(args, 0)
      const text = positionalText(args, 1)
      if (text === "") throw new UsageError("missing task text")
      const body: CreateTask = { text }
      const labels = argStrings(args, "label")
      if (labels.length > 0) body.labels = labels
      const needs = argCsv(args, "needs")
      if (needs.length > 0) body.needs = needs
      const assignedTo = argString(args, "assigned-to")
      if (assignedTo !== undefined && assignedTo !== "") {
        body.assignedTo = assignedTo
      }
      if (argBool(args, "claim")) body.claim = true
      const lease = argInteger(args, "lease", "--lease")
      if (lease !== undefined) body.lease = lease

      const created = await ctx.client.tasks.create(issue, body)
      if (created.claim) {
        saveClaim(ctx, created.task.id, {
          token: created.claim.token,
          epoch: created.claim.epoch,
          until: created.claim.until,
        })
      }
      if (ctx.json) {
        ctx.out(JSON.stringify(created, null, 2))
        return
      }
      ctx.out(
        `Created task ${created.task.id} on ${issue} (${created.task.state})`
      )
      if (created.task.awaitingApproval) {
        ctx.out("  held by the approval gate: a person must approve it")
      }
      if (created.task.needs.length > 0) {
        ctx.out(`  needs ${created.task.needs.join(", ")}`)
      }
      if (created.claim) {
        ctx.out(
          `  claimed: epoch ${created.claim.epoch}, until ${formatTimestamp(created.claim.until)}`
        )
      }
    },
  },

  {
    path: ["tasks", "claim"],
    summary: "Claim a ready task (a lease you must renew)",
    details: [
      "Claiming takes a lease (5 minutes by default). The token board returns is a\nsecret shown once: it is saved to a local file so complete/fail/block/renew/\nrelease can send the proof. If the lease expires the task goes back to ready\nand another agent may take it.",
    ],
    positionals: [
      {
        name: "task",
        description: "Task id (from tasks list)",
        required: true,
      },
    ],
    options: [opt("--lease", LEASE_HELP, { valueName: "seconds" })],
    examples: ["bord tasks claim 1843", "bord tasks claim 1843 --lease 900"],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const lease = argInteger(args, "lease", "--lease")
      const claimed = await ctx.client.tasks.claim(
        taskId,
        lease === undefined ? {} : { lease }
      )
      saveClaim(ctx, taskId, {
        token: claimed.token,
        epoch: claimed.epoch,
        until: claimed.until,
      })
      if (ctx.json) {
        ctx.out(JSON.stringify(claimed, null, 2))
        return
      }
      printClaim(ctx, taskId, claimed)
    },
  },

  {
    path: ["tasks", "claim-next"],
    summary: "Claim the first ready task of an issue",
    details: [
      "Looks at the issue's ready tasks in order and claims the first one it wins.\nLosing a race to another agent is fine: it moves on to the next task. Exits 1\nwhen there is nothing ready to claim.",
    ],
    options: [
      opt("--issue", "Issue key (API-12) or id", { valueName: "issue" }),
      opt("--lease", LEASE_HELP, { valueName: "seconds" }),
    ],
    examples: ["bord tasks claim-next --issue API-12"],
    run: async (ctx, args) => {
      const issue = requiredOption(args, "issue", "--issue")
      const lease = argInteger(args, "lease", "--lease")

      const page = await ctx.client.tasks.list(issue, {
        state: ["ready"],
        limit: 50,
      })
      for (const task of page.items) {
        try {
          const claimed = await ctx.client.tasks.claim(
            task.id,
            lease === undefined ? {} : { lease }
          )
          saveClaim(ctx, task.id, {
            token: claimed.token,
            epoch: claimed.epoch,
            until: claimed.until,
          })
          if (ctx.json) {
            ctx.out(JSON.stringify(claimed, null, 2))
            return
          }
          printClaim(ctx, task.id, claimed)
          return
        } catch (error) {
          if (isClaimRace(error)) continue
          throw error
        }
      }

      throw new CliError(`no ready tasks to claim on ${issue}`)
    },
  },

  {
    path: ["tasks", "complete"],
    summary: "Complete a claimed task, with proof",
    details: [
      "The result note is required: commit hash, test output, links — something a\nperson can check. The saved claim is used automatically; --token/--epoch are\nthe manual fallback. Completing removes the saved claim.",
    ],
    positionals: [
      { name: "task", description: "Task id", required: true },
      {
        name: "result",
        description:
          "Proof of work (commit, test output, links); - reads stdin",
        required: true,
        variadic: true,
      },
    ],
    options: proofOptions(),
    examples: [
      'bord tasks complete 1843 "proof: commit abc123, pnpm test passes"',
      "bord tasks complete 1843 - < proof.md",
    ],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const result = (await trailingText(ctx, args, 1)).trim()
      if (result === "")
        throw new UsageError("missing result note (proof of work)")
      const proof = requiredProof(ctx, args, taskId)
      const task = await ctx.client.tasks.complete(taskId, { ...proof, result })
      ctx.claims.delete(taskId)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Completed task ${taskId}`)
      ctx.out(`  ${result.split("\n")[0]}`)
    },
  },

  {
    path: ["tasks", "fail"],
    summary: "Give up on a claimed task, with a reason",
    details: [
      "Use when the work cannot be done: the reason is shown to people and the\nissue owner. The saved claim is removed.",
    ],
    positionals: [
      { name: "task", description: "Task id", required: true },
      {
        name: "reason",
        description: "Why it failed; - reads stdin",
        required: true,
        variadic: true,
      },
    ],
    options: proofOptions(),
    examples: ['bord tasks fail 1843 "the endpoint doesn\'t exist yet"'],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const reason = (await trailingText(ctx, args, 1)).trim()
      if (reason === "") throw new UsageError("missing failure reason")
      const proof = requiredProof(ctx, args, taskId)
      const task = await ctx.client.tasks.fail(taskId, { ...proof, reason })
      ctx.claims.delete(taskId)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Failed task ${taskId}: ${reason.split("\n")[0]}`)
    },
  },

  {
    path: ["tasks", "block"],
    summary: "Block a task with a question for a person",
    details: [
      'This is how an agent asks for help. The issue gets a "needs input" badge,\nits owner gets an inbox item and a Mattermost ping, and a reply in the issue\'s\nthread unblocks the task. The claim is kept while blocked; write your question\nso a person can answer it without extra context.',
    ],
    positionals: [
      { name: "task", description: "Task id", required: true },
      {
        name: "question",
        description: "What you need from a person; - reads stdin",
        required: true,
        variadic: true,
      },
    ],
    options: proofOptions(),
    examples: [
      'bord tasks block 1843 "Should this land on main or a release branch?"',
    ],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const question = (await trailingText(ctx, args, 1)).trim()
      if (question === "") throw new UsageError("missing question")
      const body: BlockTask = { question }
      const proof = optionalProof(ctx, args, taskId)
      if (proof) {
        body.epoch = proof.epoch
        body.token = proof.token
      }
      const task = await ctx.client.tasks.block(taskId, body)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Blocked task ${taskId} with a question:`)
      ctx.out(`  ${question.split("\n")[0]}`)
      ctx.out(
        "  the issue now shows needs input; a reply in its thread unblocks it"
      )
    },
  },

  {
    path: ["tasks", "unblock"],
    summary: "Answer a blocked task and unblock it (usually a person)",
    details: [
      "The answer is posted as a reply in the task's thread before the task is\nreleased. Leave it out to unblock without a comment.",
    ],
    positionals: [
      { name: "task", description: "Task id", required: true },
      {
        name: "answer",
        description: "Reply to the agent's question; - reads stdin",
        variadic: true,
      },
    ],
    options: [
      opt("--answer", "Reply to the agent's question, or - for stdin", {
        valueName: "text",
      }),
    ],
    examples: [
      'bord tasks unblock 1843 --answer "Land it on main; the release branch is frozen."',
      'bord tasks unblock 1843 "Land it on main."',
      "bord tasks unblock 1843",
    ],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const flagAnswer = argString(args, "answer")
      const answer =
        flagAnswer === undefined
          ? await trailingText(ctx, args, 1)
          : ((await textOrStdin(ctx, flagAnswer)) ?? "")
      const body = answer === "" ? {} : { answer }
      const task = await ctx.client.tasks.unblock(taskId, body)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Unblocked task ${taskId} (${task.state})`)
    },
  },

  {
    path: ["tasks", "renew"],
    summary: "Extend a claim's lease",
    details: [
      "Long jobs should renew before the lease runs out (default 5 minutes),\notherwise the task goes back to ready and someone else may claim it.",
    ],
    positionals: [{ name: "task", description: "Task id", required: true }],
    options: [
      opt("--lease", LEASE_HELP, { valueName: "seconds" }),
      ...proofOptions(),
    ],
    examples: ["bord tasks renew 1843", "bord tasks renew 1843 --lease 900"],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const proof = requiredProof(ctx, args, taskId)
      const lease = argInteger(args, "lease", "--lease")
      const renewed = await ctx.client.tasks.renew(taskId, {
        ...proof,
        ...(lease === undefined ? {} : { lease }),
      })
      saveClaim(ctx, taskId, {
        token: proof.token,
        epoch: proof.epoch,
        until: renewed.until,
      })
      if (ctx.json) {
        ctx.out(JSON.stringify(renewed, null, 2))
        return
      }
      ctx.out(`Renewed task ${taskId} until ${formatTimestamp(renewed.until)}`)
    },
  },

  {
    path: ["tasks", "release"],
    summary: "Give a claimed task back (ready again)",
    details: [
      "Releases the claim without failing the task, so another agent or person can\npick it up. The saved claim is removed.",
    ],
    positionals: [{ name: "task", description: "Task id", required: true }],
    options: proofOptions(),
    examples: ["bord tasks release 1843"],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const proof = requiredProof(ctx, args, taskId)
      const task = await ctx.client.tasks.release(taskId, proof)
      ctx.claims.delete(taskId)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Released task ${taskId} (${task.state})`)
    },
  },

  {
    path: ["tasks", "approve"],
    summary:
      "Approve an agent-created task held by the approval gate (people only)",
    details: [
      "Only available to people. Fails with 403 when the caller is an agent key.",
    ],
    positionals: [{ name: "task", description: "Task id", required: true }],
    examples: ["bord --as-user ronin tasks approve 1843"],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const task = await ctx.client.tasks.approve(taskId)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Approved task ${taskId} (${task.state})`)
    },
  },

  {
    path: ["tasks", "cancel"],
    summary: "Call a task off, with a reason",
    details: ["No claim needed; the reason is posted to the task's thread."],
    positionals: [
      { name: "task", description: "Task id", required: true },
      {
        name: "reason",
        description: "Why it is canceled",
        required: true,
        variadic: true,
      },
    ],
    examples: ['bord tasks cancel 1843 "superseded by API-18"'],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const reason = positionalText(args, 1)
      if (reason === "") throw new UsageError("missing cancellation reason")
      const task = await ctx.client.tasks.cancel(taskId, { reason })
      ctx.claims.delete(taskId)
      if (ctx.json) {
        ctx.out(JSON.stringify(task, null, 2))
        return
      }
      ctx.out(`Canceled task ${taskId}: ${reason.split("\n")[0]}`)
    },
  },
]
