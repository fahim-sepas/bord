/**
 * Batch task creation retry state.
 *
 * Only the last confirmed predecessor and the one request whose outcome may be
 * unknown are kept. Every new step gets a fresh key just before it is sent, so
 * identical lines stay distinct. On retry, a pending request replays with its
 * exact original body and key (even if the chain checkbox changed); steps after
 * it follow the current chain setting.
 */

import { IdempotencyKeys } from "../../lib/idempotency"

export type CreateTaskBody = {
  text: string
  needs: string[]
  claim: boolean
}

export type PendingCreate = {
  body: CreateTaskBody
  idempotencyKey: string
}

export type BatchRetryState = {
  issueKey: string
  /** Last confirmed task id, for the next chained step. */
  predecessorId: string | null
  /** The failed step that may already exist on the server. */
  pending: PendingCreate | null
}

export type TaskCreator = (
  issueKey: string,
  body: CreateTaskBody,
  options: { idempotencyKey: string }
) => Promise<{ task: { id: string } }>

export type PlanEntry = { lineIndex: number; text: string }

export function parsePlanEntries(raw: string): PlanEntry[] {
  const entries: PlanEntry[] = []
  raw.split("\n").forEach((line, lineIndex) => {
    const cleaned = line.replace(/^\s*(?:[-*+]|\d+[.)]|\[[ xX]\])\s+/, "").trim()
    if (cleaned) entries.push({ lineIndex, text: cleaned })
  })
  return entries
}

// Each new step needs a fresh key even when two lines have identical text, so
// advance a unique input through the shared key generator before every send.
const batchKeySequence = new IdempotencyKeys()
let batchKeyCounter = 0

export function makeIdempotencyKey(): string {
  return batchKeySequence.key("createTask", "batch-step", {
    sequence: ++batchKeyCounter,
  })
}

export type BatchRunOutcome =
  | { status: "success"; created: number; plan: null }
  | {
      status: "error"
      created: number
      total: number
      error: unknown
      plan: BatchRetryState
      /** Remaining composer text, or null when the first line failed. */
      remainingText: string | null
    }

export async function runBatchPlan(input: {
  issueKey: string
  rawText: string
  existing: BatchRetryState | null
  chainSequentially: boolean
  create: TaskCreator
  createKey?: () => string
}): Promise<BatchRunOutcome> {
  const entries = parsePlanEntries(input.rawText)
  if (entries.length === 0) {
    return { status: "success", created: 0, plan: null }
  }
  const createKey = input.createKey ?? makeIdempotencyKey
  const existing =
    input.existing && input.existing.issueKey === input.issueKey
      ? input.existing
      : null
  let predecessorId = existing?.predecessorId ?? null
  let pending = existing?.pending ?? null
  let created = 0

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!
    const replay =
      index === 0 && pending && pending.body.text === entry.text
        ? pending
        : null
    if (index === 0 && !replay) pending = null

    const body: CreateTaskBody = replay
      ? {
          text: replay.body.text,
          needs: [...replay.body.needs],
          claim: replay.body.claim,
        }
      : {
          text: entry.text,
          needs:
            input.chainSequentially && predecessorId ? [predecessorId] : [],
          claim: false,
        }
    const idempotencyKey = replay ? replay.idempotencyKey : createKey()

    try {
      const result = await input.create(input.issueKey, body, {
        idempotencyKey,
      })
      predecessorId = result.task.id
      created += 1
    } catch (error) {
      return {
        status: "error",
        created,
        total: entries.length,
        error,
        remainingText:
          index > 0
            ? input.rawText.split("\n").slice(entry.lineIndex).join("\n")
            : null,
        plan: {
          issueKey: input.issueKey,
          predecessorId,
          pending: {
            body: { ...body, needs: [...body.needs] },
            idempotencyKey,
          },
        },
      }
    }
  }

  return { status: "success", created, plan: null }
}
