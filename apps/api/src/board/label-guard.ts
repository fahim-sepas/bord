import { AsyncLocalStorage } from "node:async_hooks"
import type { Middleware } from "@vercel/board"

/**
 * Labels under `bord.` are bord's bookkeeping on board: which issue a thread
 * or task belongs to (`bord.issue`, `bord.key`), what a message is
 * (`bord.kind`, `bord.event`). Anyone with board access could otherwise set
 * them on their own posts through `/api/board`, and attach a post to an issue
 * or pass it off as an issue edit. Only bord writes them.
 */
export const BORD_LABEL_PREFIX = "bord."

const bordWrites = new AsyncLocalStorage<true>()

/**
 * Runs `fn` as bord's own write: the gateway wraps its calls into board in it,
 * so the guard lets their labels through. A caller of `/api/board` can't reach
 * it: the context lives in this process, not in the request.
 */
export function asBord<T>(fn: () => T): T {
  return bordWrites.run(true, fn)
}

export function reservedLabels(keys: Iterable<string>): string[] {
  return [...keys].filter((key) => key.startsWith(BORD_LABEL_PREFIX))
}

/**
 * Board middleware (it sees every post, task root and edit before it lands):
 * drops a post that carries `bord.*` labels unless bord wrote it, through the
 * gateway or board's handle (`board:client`, which only bord's code holds).
 * Label changes on existing messages don't go through middleware: the
 * `/api/board` mount refuses those (see `refuseReservedLabelChange`).
 */
export const bordLabelGuard: Middleware = async ({ write, source, respond, next }) => {
  if (write.kind !== "post" || bordWrites.getStore() || source.kind === "client") return next()
  const reserved = reservedLabels(Object.keys(write.labels ?? {}))
  if (reserved.length === 0) return next()
  await respond(`labels under ${BORD_LABEL_PREFIX} are bord's own; drop ${reserved.join(", ")}`)
}

const LABELS_PATH = /\/messages\/[^/]+\/labels$/

/**
 * For the `/api/board` mount: a 403 for `POST /messages/:id/labels` that sets
 * or unsets a `bord.*` label, or null to let the request through. Reads the
 * body from a clone, so the original can still be forwarded.
 */
export async function refuseReservedLabelChange(request: Request): Promise<Response | null> {
  if (request.method !== "POST" || !LABELS_PATH.test(new URL(request.url).pathname)) return null
  type LabelBody = { set?: Record<string, unknown>; unset?: unknown } | null
  let body: LabelBody
  try {
    body = (await request.clone().json()) as LabelBody
  } catch {
    return null // board answers a body it can't read itself
  }
  const unset = Array.isArray(body?.unset) ? body.unset.map(String) : []
  const keys = [...Object.keys(body?.set ?? {}), ...unset]
  const reserved = reservedLabels(keys)
  if (reserved.length === 0) return null
  return Response.json(
    {
      error: {
        code: "forbidden",
        message: `labels under ${BORD_LABEL_PREFIX} are bord's own; can't change ${reserved.join(", ")}`,
      },
    },
    { status: 403 }
  )
}
