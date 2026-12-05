import type {
  Board,
  BoardEventView,
  MessageView,
  TaskClaim,
  TasksPage,
  ThreadsPage,
  ThreadView,
} from "@vercel/board"
import type { Actor } from "../auth/types.ts"
import { ApiError } from "../http/errors.ts"
import type { BoardIdentity } from "./identity.ts"
import { asBord } from "./label-guard.ts"

export type Labels = Record<string, string>

type Query = Record<string, string | number | boolean | string[] | undefined>

/**
 * Our server-side calls into board, acting as a real actor.
 *
 * The board handle's own methods (`team.post(...)`) act as board's own code
 * (`board:client`) on a backend we keep, not as the user. So instead each
 * call is an HTTP request to board's protocol, dispatched in-process to
 * `team.fetch` with the actor's identity headers (see identity.ts): the same
 * path, authentication and authorization as a request from `vb` or the
 * browser. Paths and bodies are board's HTTP API (docs/04-reference/03-http.md
 * in the package).
 */
export class BoardGateway {
  readonly #team: Board
  readonly #identity: BoardIdentity
  readonly #url: string
  readonly #scopeOf: (actor: Actor) => Promise<string | null>

  constructor(options: {
    team: Board
    identity: BoardIdentity
    url: string
    scopeOf: (actor: Actor) => Promise<string | null>
  }) {
    this.#team = options.team
    this.#identity = options.identity
    this.#url = options.url
    this.#scopeOf = options.scopeOf
  }

  /** A client that acts as `actor` on every call. */
  as(actor: Actor): BoardActorClient {
    return new BoardActorClient(async (method, path, init) => {
      const url = new URL(this.#url + path)
      for (const [key, value] of Object.entries(init.query ?? {})) {
        if (value === undefined) continue
        for (const v of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(v))
      }
      const headers = this.#identity.headersFor(actor, await this.#scopeOf(actor))
      if (init.body !== undefined) headers.set("content-type", "application/json")
      // bord's own write: its `bord.*` labels pass the label guard.
      const response = await asBord(() =>
        this.#team.fetch(
          new Request(url, {
            method,
            headers,
            ...(init.signal ? { signal: init.signal } : {}),
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
          })
        )
      )
      const text = await response.text()
      const json = text ? (JSON.parse(text) as unknown) : null
      if (!response.ok) throw boardError(response.status, json)
      return json
    })
  }
}

type Call = (
  method: "GET" | "POST",
  path: string,
  init: { query?: Query; body?: unknown; signal?: AbortSignal }
) => Promise<unknown>

const id = (value: string) => encodeURIComponent(value)

export class BoardActorClient {
  readonly #call: Call

  constructor(call: Call) {
    this.#call = call
  }

  /** Makes a channel before anything posts to it. Idempotent. */
  async createChannel(path: string) {
    await this.#call("POST", "/channels", { body: { path } })
  }

  /** Start a thread. `key` makes it idempotent (board's `id`). */
  async post(channel: string, input: { text: string; labels?: Labels; key?: string }) {
    const out = (await this.#call("POST", "/messages", {
      body: { channel, text: input.text, labels: input.labels, id: input.key },
    })) as { message: MessageView }
    return out.message
  }

  async reply(re: string, input: { text: string; labels?: Labels; key?: string }) {
    const out = (await this.#call("POST", "/messages", {
      body: { re, text: input.text, labels: input.labels, id: input.key },
    })) as { message: MessageView }
    return out.message
  }

  /** The thread around a message: root, replies (newest `limit`, or `limit` after `after`). */
  async thread(messageId: string, query: { after?: string; limit?: number } = {}) {
    return (await this.#call("GET", `/messages/${id(messageId)}`, { query })) as ThreadView
  }

  /** Set or unset labels on a message (`POST /messages/:id/labels`). */
  async labels(messageId: string, body: { set?: Labels; unset?: string[] }) {
    await this.#call("POST", `/messages/${id(messageId)}/labels`, { body })
  }

  /**
   * One long-poll read of board's event feed (no `wait`): the matching events
   * after `after`, and the cursor it examined up to. Board scans a bounded
   * number of events per call, so read again from `cursor` until it stops moving.
   * `last` (1–100, without `after`) answers the newest matching events instead,
   * with the feed's end as `cursor`. `wait` holds until a match arrives.
   */
  async events(query: {
    after?: string
    last?: number
    /** Long-poll: seconds to hold for the first match (board allows up to 300). */
    wait?: number
    channel?: string
    re?: string
    label?: string[]
  }, signal?: AbortSignal) {
    return (await this.#call("GET", "/events", { query, signal })) as { events: BoardEventView[]; cursor: string }
  }

  async threads(query: { channel?: string; label?: string[]; text?: string; after?: string; limit?: number }) {
    return (await this.#call("GET", "/threads", { query })) as ThreadsPage
  }

  readonly tasks = {
    create: async (input: {
      channel: string
      text: string
      labels?: Labels
      needs?: string[]
      for?: string | null
      claim?: boolean
      lease?: number
      key?: string
    }) => {
      const { key, ...body } = input
      return (await this.#call("POST", "/tasks", { body: { ...body, id: key } })) as {
        task: MessageView
        claim?: TaskClaim
      }
    },
    list: async (query: { channel?: string; label?: string[]; state?: string; after?: string; limit?: number }) =>
      (await this.#call("GET", "/tasks", { query })) as TasksPage,
    claim: async (taskId: string, body: { lease?: number }) =>
      (await this.#call("POST", `/tasks/${id(taskId)}/claim`, { body })) as { task: MessageView; claim: TaskClaim },
    renew: async (taskId: string, body: { epoch: number; token: string; lease?: number }) =>
      (await this.#call("POST", `/tasks/${id(taskId)}/renew`, { body })) as { task: MessageView; until: string },
    release: (taskId: string, body: { epoch: number; token: string }) => this.#taskOp(taskId, "release", body),
    complete: (taskId: string, body: { epoch: number; token: string; result: string }) =>
      this.#taskOp(taskId, "complete", body),
    fail: (taskId: string, body: { epoch: number; token: string; reason: string }) =>
      this.#taskOp(taskId, "fail", body),
    block: (taskId: string, body: { reason: string; kind?: string; epoch?: number; token?: string }) =>
      this.#taskOp(taskId, "block", body),
    unblock: (taskId: string) => this.#taskOp(taskId, "unblock", {}),
    cancel: (taskId: string, body: { reason: string }) => this.#taskOp(taskId, "cancel", body),
  }

  async #taskOp(taskId: string, op: string, body: unknown) {
    const out = (await this.#call("POST", `/tasks/${id(taskId)}/${op}`, { body })) as { task: MessageView }
    return out.task
  }
}

/** Board's `{ error: { code, message } }` → our ApiError, keeping board's code in details. */
function boardError(status: number, json: unknown): ApiError {
  const error = (json as { error?: { code?: string; message?: string } } | null)?.error
  const message = error?.message ?? `board answered ${status}`
  const details = { boardStatus: status, boardCode: error?.code ?? null }
  if (status === 400) return new ApiError("bad_request", message, { details })
  if (status === 401) return new ApiError("unauthorized", message, { details })
  if (status === 403) return new ApiError("forbidden", message, { details })
  if (status === 404) return new ApiError("not_found", message, { details })
  if (status === 409) return new ApiError("conflict", message, { details })
  return new ApiError("board_error", message, { details })
}
