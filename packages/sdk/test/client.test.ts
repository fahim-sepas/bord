// Transport tests: URLs, headers, errors, JSON bodies and the SSE parser.
import type { RouteResponse } from "@bord/contracts"
import { describe, expect, it } from "vitest"
import { BordApiError, createBordClient } from "../src/index.ts"

type RecordedCall = { url: URL; init: RequestInit }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function fakeFetch(body: unknown, status = 200) {
  const calls: RecordedCall[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    calls.push({
      url: new URL(String(input), "http://localhost"),
      init: init ?? {},
    })
    return json(body, status)
  }
  return { fetch: fetchImpl, calls }
}

function header(call: RecordedCall, name: string): string | null {
  return new Headers(call.init.headers).get(name)
}

describe("createBordClient", () => {
  it("serializes list queries as comma-joined arrays", async () => {
    const { fetch, calls } = fakeFetch({ items: [], nextCursor: null })
    const client = createBordClient({ baseUrl: "http://api.test", fetch })

    await client.issues.list({ state: ["todo", "done"], q: "x" })

    const call = calls[0]!
    expect(call.init.method).toBe("GET")
    expect(call.url.origin).toBe("http://api.test")
    expect(call.url.pathname).toBe("/api/v1/issues")
    expect(call.url.searchParams.get("state")).toBe("todo,done")
    expect(call.url.searchParams.get("q")).toBe("x")
  })

  it("builds path params and sends credentials", async () => {
    const { fetch, calls } = fakeFetch({ id: "API-1" })
    const client = createBordClient({ baseUrl: "http://api.test", fetch })

    await client.issues.get("API-1")

    const call = calls[0]!
    expect(call.url.pathname).toBe("/api/v1/issues/API-1")
    expect(call.init.credentials).toBe("include")
  })

  it("sends agent and dev-user headers", async () => {
    const { fetch, calls } = fakeFetch({})
    const client = createBordClient({
      baseUrl: "http://api.test",
      fetch,
      agentKey: "secret",
      userId: "user-1",
    })

    await client.me()

    const call = calls[0]!
    expect(header(call, "authorization")).toBe("Bearer secret")
    expect(header(call, "x-bord-user")).toBe("user-1")
  })

  it("throws BordApiError for an API error body", async () => {
    const { fetch } = fakeFetch(
      { error: { code: "not_found", message: "nope" } },
      404
    )
    const client = createBordClient({ baseUrl: "http://api.test", fetch })

    const error: unknown = await client.issues
      .get("API-1")
      .catch((e: unknown) => e)

    expect(error).toBeInstanceOf(BordApiError)
    const apiError = error as BordApiError
    expect(apiError.status).toBe(404)
    expect(apiError.code).toBe("not_found")
    expect(apiError.message).toBe("nope")
  })

  it("calls the pulse summary route with its project query", async () => {
    const { fetch, calls } = fakeFetch({})
    const client = createBordClient({ baseUrl: "http://api.test", fetch })

    await client.pulse.summary({ project: "API" })

    const call = calls[0]!
    expect(call.init.method).toBe("GET")
    expect(call.url.pathname).toBe("/api/v1/pulse/summary")
    expect(call.url.searchParams.get("project")).toBe("API")
  })

  it("sends JSON bodies with a content-type", async () => {
    const { fetch, calls } = fakeFetch({ id: "c1" }, 201)
    const client = createBordClient({ baseUrl: "http://api.test", fetch })

    await client.comments.create("API-1", { body: "hello" })

    const call = calls[0]!
    expect(call.init.method).toBe("POST")
    expect(header(call, "content-type")).toBe("application/json")
    expect(JSON.parse(String(call.init.body))).toEqual({ body: "hello" })
  })

  it("parses SSE events split across chunks", async () => {
    const first = {
      cursor: "1",
      type: "issue.created",
      at: "2026-12-05T00:00:00.000Z",
      actor: null,
      projectId: null,
      issueId: null,
      messageId: null,
      userId: null,
    }
    const second = { ...first, cursor: "2", type: "comment.created" }

    const payload =
      `event: issue.created\nid: 1\ndata: ${JSON.stringify(first)}\n\n` +
      `: keep-alive\n\n` +
      `event: comment.created\nid: 2\ndata: ${JSON.stringify(second)}\n\n`
    // Split in the middle of the first JSON line, then again mid-stream.
    const firstCut = payload.indexOf('"cursor":"1"') + 6
    const secondCut = firstCut + 40
    const chunks = [
      payload.slice(0, firstCut),
      payload.slice(firstCut, secondCut),
      payload.slice(secondCut),
    ]

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    })

    const calls: RecordedCall[] = []
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({
        url: new URL(String(input), "http://localhost"),
        init: init ?? {},
      })
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }

    const client = createBordClient({
      baseUrl: "http://api.test",
      fetch: fetchImpl,
    })
    const seen: RouteResponse<"events">[] = []
    for await (const event of client.events()) seen.push(event)

    expect(seen).toEqual([first, second])
    expect(header(calls[0]!, "accept")).toBe("text/event-stream")
  })
})
