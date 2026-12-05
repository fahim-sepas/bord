import { AsyncLocalStorage } from "node:async_hooks"
import type { Middleware } from "@vercel/board"

/**
 * Labels under `bord.` are bord's bookkeeping on board: which issue a thread
 * or task belongs to (`bord.issue`, `bord.key`), what a message is
 * (`bord.kind`, `bord.event`). Anyone with board access could otherwise set
 * them through `/api/board` and attach a post to an issue or pass it off as an
 * issue edit. Only bord writes them. Two layers:
 *
 * - `guardBoardRequest`, on the `/api/board` mount: only the routes people and
 *   `vb` need, and none of them may carry, set or unset a `bord.*` label.
 * - `bordLabelGuard`, board middleware: drops any post or task root with a
 *   `bord.*` label that bord didn't write, whatever route or timer it came by.
 */
export const BORD_LABEL_PREFIX = "bord."

const bordWrites = new AsyncLocalStorage<true>()

/**
 * Runs `fn` as bord's own write: the gateway wraps its calls into board in it.
 * The middleware honours it only for a write that comes in as an HTTP request
 * (`source.kind === "api"`): board's timers (schedules re-armed during a
 * gateway call) can inherit the context, but their writes aren't `api`.
 */
export function asBord<T>(fn: () => T): T {
  return bordWrites.run(true, fn)
}

export function reservedLabels(keys: Iterable<string>): string[] {
  return [...keys].filter((key) => key.startsWith(BORD_LABEL_PREFIX))
}

/**
 * Board middleware (posts, task roots and edits, before they land): drops a
 * post that carries `bord.*` labels unless bord's gateway made the request or
 * board's handle (`board:client`, which only bord's code holds) wrote it.
 */
export const bordLabelGuard: Middleware = async ({ write, source, respond, next }) => {
  if (write.kind !== "post") return next()
  if (source.kind === "client" || (source.kind === "api" && bordWrites.getStore())) return next()
  const reserved = reservedLabels(Object.keys(write.labels ?? {}))
  if (reserved.length === 0) return next()
  await respond(`labels under ${BORD_LABEL_PREFIX} are bord's own; drop ${reserved.join(", ")}`)
}

const ID = "[^/]+"
/**
 * Writes the `/api/board` mount passes on. Board's other routes (syncs,
 * imports, watchers, grants, schemas, platform ingress) are for a board's
 * operator, and bord runs none of them; reads (GET) all pass.
 */
const ALLOWED_POSTS = [
  "/channels",
  "/messages",
  `/messages/${ID}/(edit|delete|reactions|labels|typing)`,
  "/attachments",
  "/schedules",
  `/schedules/${ID}/cancel`,
  "/tasks",
  "/tasks/batch",
  "/tasks/claim",
  `/tasks/${ID}/(claim|renew|release|complete|fail|block|unblock|reopen|assign|needs|cancel)`,
].map((pattern) => new RegExp(`^${pattern}$`))

function refuse(status: number, code: string, message: string) {
  return Response.json({ error: { code, message } }, { status })
}

type Body = Record<string, unknown> | null

/** The `bord.*` keys a write's JSON body would put on, or take off, a message. */
function reservedIn(path: string, body: Body): string[] {
  if (!body) return []
  const keysOf = (value: unknown) => (value && typeof value === "object" ? Object.keys(value) : [])
  if (/\/labels$/.test(path)) {
    const unset = Array.isArray(body.unset) ? body.unset.map(String) : []
    return reservedLabels([...keysOf(body.set), ...unset])
  }
  if (path === "/tasks/batch") {
    const tasks = Array.isArray(body.tasks) ? (body.tasks as Body[]) : []
    return reservedLabels(tasks.flatMap((task) => keysOf(task?.labels)))
  }
  return reservedLabels(keysOf(body.labels))
}

/**
 * For the `/api/board` mount: a refusal, or null to pass the request on.
 * Paths are matched as board routes them, so one with a trailing slash or an
 * empty segment (which board would normalise to another route) is refused.
 * Reads the body from a clone, so the original can still be forwarded.
 */
export async function guardBoardRequest(request: Request, basePath: string): Promise<Response | null> {
  const pathname = new URL(request.url).pathname
  if (!pathname.startsWith(basePath)) return null
  const path = pathname.slice(basePath.length) || "/"
  if (path !== "/" && (path.endsWith("/") || path.includes("//"))) {
    return refuse(404, "not_found", `no board route ${path}: drop the trailing or doubled slash`)
  }
  if (request.method === "GET" || request.method === "HEAD") return null
  if (request.method !== "POST" || !ALLOWED_POSTS.some((route) => route.test(path))) {
    return refuse(403, "forbidden", `${request.method} ${path} isn't open through bord`)
  }

  let body: Body = null
  try {
    const parsed: unknown = await request.clone().json()
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Body
  } catch {
    // No body, or one board can't read either: board answers it.
  }
  if (path === "/tasks" && body?.re !== undefined) {
    return refuse(403, "forbidden", "bord makes tasks of its own threads: use `bord tasks create`")
  }
  const reserved = reservedIn(path, body)
  if (reserved.length > 0) {
    return refuse(403, "forbidden", `labels under ${BORD_LABEL_PREFIX} are bord's own; can't set or unset ${reserved.join(", ")}`)
  }
  return null
}
