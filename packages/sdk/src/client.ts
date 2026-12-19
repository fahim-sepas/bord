// The transport: one typed JSON request and one SSE reader for the bord API.
import { buildPath, routes } from "@bord/contracts"
import type {
  RouteBody,
  RouteName,
  RouteParams,
  RouteQuery,
  RouteResponse,
} from "@bord/contracts"

export type BordClientOptions = {
  /** API origin. Default `""`: same origin (browser). */
  baseUrl?: string
  /** Sent as `Authorization: Bearer <key>`. */
  agentKey?: string
  /** Sent as `x-bord-user: <userId>`: dev mock auth for scripts. */
  userId?: string
  /** Override for tests or non-global fetch. */
  fetch?: typeof fetch
  /** Extra headers on every request. */
  headers?: Record<string, string>
}

/** Per-call options. */
export type BordRequestInit = { signal?: AbortSignal; idempotencyKey?: string }

type RequestArgs<N extends RouteName> = {
  params?: RouteParams<N>
  query?: RouteQuery<N>
  body?: RouteBody<N>
}

const JSON_HEADERS = { accept: "application/json" } as const
const SSE_HEADERS = { accept: "text/event-stream" } as const

/** A non-2xx answer, parsed from the API's {@link ApiErrorBody}. */
export class BordApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: unknown

  constructor(
    status: number,
    code: string,
    message: string,
    details?: unknown
  ) {
    super(message)
    this.name = "BordApiError"
    this.status = status
    this.code = code
    this.details = details
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** `{ state: ["todo", "done"], q: "x" }` → `?state=todo,done&q=x`. */
function toQueryString(query: unknown): string {
  if (!isRecord(query)) return ""
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    const text = Array.isArray(value)
      ? value.map(String).join(",")
      : String(value)
    if (text === "") continue
    search.set(key, text)
  }
  const serialized = search.toString()
  return serialized === "" ? "" : `?${serialized}`
}

async function toApiError(response: Response): Promise<BordApiError> {
  let code = "internal"
  let message = `HTTP ${response.status}`
  let details: unknown
  try {
    const body: unknown = await response.json()
    if (isRecord(body) && isRecord(body["error"])) {
      const error = body["error"]
      if (
        typeof error["code"] === "string" &&
        typeof error["message"] === "string"
      ) {
        code = error["code"]
        message = error["message"]
        details = error["details"]
      }
    }
  } catch {
    // Not JSON: keep the generic HTTP status body.
  }
  return new BordApiError(response.status, code, message, details)
}

/**
 * Bind the options once and get the two transport functions. `createBordClient`
 * turns `request` into one method per route.
 */
export function createRequester(options: BordClientOptions = {}) {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "")
  const fetchImpl = options.fetch ?? globalThis.fetch

  const baseHeaders: Record<string, string> = { ...options.headers }
  if (options.agentKey)
    baseHeaders["Authorization"] = `Bearer ${options.agentKey}`
  if (options.userId) baseHeaders["x-bord-user"] = options.userId

  async function request<N extends RouteName>(
    name: N,
    args: RequestArgs<N> = {},
    init: BordRequestInit = {}
  ): Promise<RouteResponse<N>> {
    const def = routes[name] as { method: string; path: string; stream?: true }
    if (def.stream)
      throw new Error(`route "${name}" is an SSE stream; use events()`)

    const path = buildPath(
      def.path,
      (args.params ?? {}) as unknown as Record<string, string>
    )
    const body = args.body
    const hasBody = body !== undefined
    const response = await fetchImpl(
      baseUrl + path + toQueryString(args.query),
      {
        method: def.method,
        headers: hasBody
          ? {
              ...baseHeaders,
              ...JSON_HEADERS,
              ...(init.idempotencyKey !== undefined ? {"Idempotency-Key":init.idempotencyKey} : {}),
              "content-type": "application/json",
            }
          : { ...baseHeaders, ...JSON_HEADERS },
        body: hasBody ? JSON.stringify(body) : undefined,
        credentials: "include",
        signal: init.signal,
      }
    )

    if (!response.ok) throw await toApiError(response)
    if (name === "downloadAttachment") return response as RouteResponse<N>
    const text = await response.text()
    return (text === "" ? undefined : JSON.parse(text)) as RouteResponse<N>
  }

  async function* events(
    query?: RouteQuery<"events">,
    init: BordRequestInit = {}
  ): AsyncGenerator<RouteResponse<"events">, void, unknown> {
    const response = await fetchImpl(
      baseUrl + routes.events.path + toQueryString(query),
      {
        method: "GET",
        headers: { ...baseHeaders, ...SSE_HEADERS },
        credentials: "include",
        signal: init.signal,
      }
    )
    if (!response.ok) throw await toApiError(response)
    if (!response.body) throw new Error("the events response has no body")

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let dataLines: string[] = []
    const pending: RouteResponse<"events">[] = []

    function handleLine(line: string): void {
      if (line === "") {
        if (dataLines.length > 0) {
          pending.push(
            JSON.parse(dataLines.join("\n")) as RouteResponse<"events">
          )
          dataLines = []
        }
        return
      }
      if (line.startsWith(":")) return // comment / keep-alive
      const colon = line.indexOf(":")
      const field = colon === -1 ? line : line.slice(0, colon)
      if (field !== "data") return // event/id/retry are informational
      let value = colon === -1 ? "" : line.slice(colon + 1)
      if (value.startsWith(" ")) value = value.slice(1)
      dataLines.push(value)
    }

    function consume(flush: boolean): void {
      while (true) {
        const match = /\r\n|\n|\r/.exec(buffer)
        if (!match) break
        // A lone `\r` at the end of a chunk may be the first half of `\r\n`.
        if (match[0] === "\r" && match.index === buffer.length - 1 && !flush)
          break
        const line = buffer.slice(0, match.index)
        buffer = buffer.slice(match.index + match[0].length)
        handleLine(line)
      }
      if (flush && buffer !== "") {
        handleLine(buffer)
        buffer = ""
        handleLine("")
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        consume(false)
        for (const event of pending.splice(0)) yield event
      }
      buffer += decoder.decode()
      consume(true)
      for (const event of pending.splice(0)) yield event
    } finally {
      reader.releaseLock()
    }
  }

  return { request, events }
}
