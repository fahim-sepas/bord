import { DEFAULT_LEASE_SECONDS } from "@bord/contracts"
import type { BlockTask, CreateTask, TaskListQuery, TaskState, TaskWait } from "@bord/contracts"
import { BordApiError } from "@bord/sdk"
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

const LEASE_HELP = `30–3600 seconds (default is ${DEFAULT_LEASE_SECONDS})`

const TASK_STATES: readonly TaskState[] = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"]

/** `30s`, `10m`, `1h`, `1d`, or bare seconds. */
export function parseDuration(raw: string, optionName: string): number {
  const match = /^(\d+)\s*([smhd]?)$/.exec(raw.trim())
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86_400 }
  if (!match || Number(match[1]) <= 0) {
    throw new UsageError(`${optionName} takes 30s, 10m, 1h, 1d or seconds, got "${raw}"`)
  }
  return Number(match[1]) * unit[match[2] as keyof typeof unit]
}

/** Seconds: 90 → "1m30s". */
function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m${seconds % 60 ? `${seconds % 60}s` : ""}`
  return `${Math.floor(seconds / 3600)}h${Math.floor((seconds % 3600) / 60) ? `${Math.floor((seconds % 3600) / 60)}m` : ""}`
}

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
    const warning = `Task ${taskId} is claimed until ${claim.until}, but could not save the claim (${message}). Check BORD_CLAIMS_FILE.`
    if (ctx.json) ctx.err(`warning: ${warning}`)
    else throw new CliError(`${warning} Without the token, wait for expiry before reclaiming this task.`)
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
      `Claiming takes a lease (${DEFAULT_LEASE_SECONDS / 60} minutes by default). The token Bord returns is a\nsecret shown once: it is saved to a local file so complete/fail/block/renew/\nrelease can send the proof. If the lease expires the task goes back to ready\nand another agent may take it.`,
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
      'This is how an agent asks for help. The issue gets a "needs input" badge\nand its owner gets an inbox item. A person\'s answer is posted in the task\'s\nthread and unblocks it; `bord tasks wait <task>` holds until then. The claim\nis kept while blocked; write your question so a person can answer it without\nextra context.',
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
        "  the issue now shows needs input; wait for the answer: bord tasks wait " + taskId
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
    path: ["tasks", "wait"],
    summary: "Wait until a task changes, e.g. until a person answers its question",
    details: [
      "Holds until the task's state is no longer what it is now (or --while), or\nsomeone else replies in its thread or comments on its issue, then prints it\nwith the latest replies, where a person's answer lands. Use it after\n`bord tasks block`, instead of polling.",
      "Exits 0 when something happened, 1 when the timeout came first. An answered task is usually ready again, not yours: claim it\nbefore you go on.",
    ],
    positionals: [{ name: "task", description: "Task id", required: true }],
    options: [
      opt("--timeout", "How long to wait: 30s, 10m, 1h or seconds (default 30m)", {
        valueName: "duration",
      }),
      opt("--while", `The state to wait out (default: the task's state now): ${TASK_STATES.join(", ")}`, {
        valueName: "state",
      }),
    ],
    examples: [
      'bord tasks block 1843 "Per-user or per-IP limits?" && bord tasks wait 1843',
      "bord tasks wait 1843 --timeout 2h --json",
      "bord tasks wait 1843 --while waiting",
    ],
    run: async (ctx, args) => {
      const taskId = positional(args, 0)
      const timeoutRaw = argString(args, "timeout")
      const total = timeoutRaw === undefined ? 1800 : parseDuration(timeoutRaw, "--timeout")
      const whileRaw = argString(args, "while")
      if (whileRaw !== undefined && !TASK_STATES.includes(whileRaw as TaskState)) {
        throw new UsageError(`--while takes one of ${TASK_STATES.join(", ")}, got "${whileRaw}"`)
      }
      let from = whileRaw as TaskState | undefined
      const deadline = Date.now() + total * 1000
      let result: TaskWait | undefined
      // The api holds each call up to 120s; keep calling until something
      // happens or the deadline. A dropped connection or a 5xx (the api
      // restarting) is retried after a pause, not the end of the wait.
      for (;;) {
        const left = Math.ceil((deadline - Date.now()) / 1000)
        if (result && (result.reason !== "timeout" || left <= 0)) break
        try {
          result = await ctx.client.tasks.wait(taskId, {
            ...(from ? { while: from } : {}),
            timeout: Math.max(1, Math.min(120, left)),
          })
          if (result.reason === "timeout") from = result.task.state
        } catch (error) {
          const transient = !(error instanceof BordApiError) || error.status >= 500
          if (!transient || Date.now() > deadline - 2_000) throw error
          await new Promise((resolve) => setTimeout(resolve, 2_000))
        }
      }
      if (ctx.json) ctx.out(JSON.stringify(result, null, 2))
      else {
        ctx.out(
          result.reason === "state"
            ? `Task ${taskId} is now ${result.task.state}${from ? ` (was ${from})` : ""}`
            : result.reason === "reply"
              ? `Task ${taskId} is still ${result.task.state}, and someone replied`
              : `Task ${taskId} is still ${result.task.state}`
        )
        const show = (title: string, comments: TaskWait["replies"]) => {
          if (comments.length === 0) return
          ctx.out(title)
          for (const comment of comments) {
            ctx.out(`  ${comment.authorDisplay} · ${formatTimestamp(comment.createdAt)}`)
            for (const line of comment.body.split("\n")) ctx.out(`    ${line}`)
          }
        }
        show("Replies in the task's thread:", result.replies)
        show("New comments on the issue:", result.comments)
      }
      if (result.reason === "timeout") throw new CliError(`nothing changed within ${formatSeconds(total)}`)
    },
  },
  {
    path: ["tasks", "renew"],
    summary: "Extend a claim's lease",
    details: [
      `Long jobs should renew before the lease runs out (default ${DEFAULT_LEASE_SECONDS / 60} minutes),\notherwise the task goes back to ready and someone else may claim it.`,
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
