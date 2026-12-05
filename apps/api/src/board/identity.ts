import { randomBytes, timingSafeEqual } from "node:crypto"
import { boardActorId } from "@bord/contracts"
import type { Authenticate } from "@vercel/board/access"
import type { Actor } from "../auth/types.ts"
import { actorUser } from "../auth/types.ts"

/**
 * How bord identities reach board.
 *
 * Board never sees our credentials. Every request into board, whether from a
 * browser/CLI through the `/api/board` mount or from our own handlers through
 * the gateway, is first resolved to an Actor by our AuthProvider, then
 * rewritten into an *internal* request: a per-process secret plus the person's
 * id and handle. Board's `authenticate` trusts only that secret, so:
 *
 * - a person is the principal `bord:user:<userId>` (kind `person`, handle = username);
 * - an agent is its owner's principal with the board profile `<agentName>`
 *   (actor `bord:user:<ownerId>+claude`, shown "claude via ronin"), forced by
 *   us via `x-board-profile`;
 * - a project-scoped agent key is narrowed with `x-board-can` to its project's channel.
 *
 * Callers can't forge any of it: the mount strips every `x-bord-*` /
 * `x-board-*` header before rewriting, and the secret never leaves the process.
 */
const SECRET_HEADER = "x-bord-internal"
const USER_HEADER = "x-bord-principal-user"
const HANDLE_HEADER = "x-bord-principal-handle"

/** Headers that callers may not pass through to board. */
const STRIPPED = ["authorization", "cookie", "x-board-profile", "x-board-can"]

export class BoardIdentity {
  readonly #secret = randomBytes(32).toString("hex")

  /** Board's `authenticate`: only our own rewritten requests are anyone. */
  readonly authenticate: Authenticate = (request) => {
    const given = request.headers.get(SECRET_HEADER)
    if (!given || !safeEqual(given, this.#secret)) return null
    const userId = request.headers.get(USER_HEADER)
    const handle = request.headers.get(HANDLE_HEADER)
    if (!userId || !handle) return null
    return { id: boardActorId(userId), kind: "person", handle }
  }

  /**
   * Headers for a board request acting as `actor`. `scope` is the channel a
   * project-scoped agent is limited to (null for no limit).
   */
  headersFor(actor: Actor | null, scope: string | null, base?: Headers): Headers {
    const headers = sanitize(base)
    if (!actor) return headers
    const user = actorUser(actor)
    headers.set(SECRET_HEADER, this.#secret)
    headers.set(USER_HEADER, user.id)
    headers.set(HANDLE_HEADER, user.username)
    if (actor.kind === "agent") {
      headers.set("x-board-profile", actor.agentName)
      if (scope) headers.set("x-board-can", `${scope}=read,post,react,label`)
    }
    return headers
  }
}

function sanitize(base?: Headers): Headers {
  const headers = new Headers(base)
  for (const name of [...headers.keys()]) {
    if (name.startsWith("x-bord-") || STRIPPED.includes(name)) headers.delete(name)
  }
  return headers
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
