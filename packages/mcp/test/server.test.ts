import { createBordClient } from "@bord/sdk"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { afterEach, describe, expect, it } from "vitest"
import { createBordMcpServer } from "../src/index.ts"

const NOW = "2026-12-05T10:00:00.000Z"
const ID = "01901234-5678-7000-8000-000000000001"

const USER = {
  id: "01901234-5678-7000-8000-0000000000aa",
  username: "ronin",
  displayName: "Ronin",
  email: null,
  role: "admin" as const,
  avatarUrl: null,
  createdAt: NOW,
}

const AGENT = {
  kind: "agent" as const,
  agentKeyId: "01901234-5678-7000-8000-0000000000bb",
  agentName: "claude",
  ownerUserId: USER.id,
  ownerUsername: "ronin",
  displayName: "claude via ronin",
  boardActorId: `bord:user:${USER.id}+claude`,
}

function issue(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    projectId: "01901234-5678-7000-8000-0000000000cc",
    projectKey: "API",
    number: 12,
    key: "API-12",
    title: "Fix the thing",
    description: "",
    state: "in_progress",
    priority: "high",
    assigneeUserId: USER.id,
    labels: ["type=bug"],
    dueDate: null,
    estimate: 3,
    needsInput: false,
    boardThreadId: "101",
    rank: "a0",
    createdBy: { ...AGENT, kind: "user", userId: USER.id, username: "ronin", displayName: "Ronin" },
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function task(overrides: Record<string, unknown> = {}) {
  const { kind: _kind, ...user } = { ...AGENT, kind: "user", userId: USER.id, username: "ronin", displayName: "Ronin" }
  return {
    id: "202",
    issueId: ID,
    text: "Do the work",
    state: "ready",
    labels: [],
    createdBy: user,
    assignedTo: null,
    needs: [],
    claim: null,
    blocked: null,
    result: null,
    reason: null,
    awaitingApproval: false,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

type Call = { url: URL; init: RequestInit }

function router(routes: Record<string, (call: Call) => Response>) {
  const calls: Call[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const call = { url: new URL(String(input)), init: init ?? {} }
    calls.push(call)
    const handler = routes[`${call.url.pathname}`]
    if (!handler) return json({ error: { code: "not_found", message: `no mock for ${call.url.pathname}` } }, 404)
    return handler(call)
  }
  return { fetch: fetchImpl, calls }
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? []
  return content.map((block) => block.text ?? "").join("\n")
}

const open: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close().catch(() => {})))
})

async function connect(fetchImpl: typeof fetch) {
  const client = createBordClient({
    baseUrl: "http://api.test",
    agentKey: "bord_ak_test",
    fetch: fetchImpl,
  })
  const server = createBordMcpServer({ client, baseUrl: "http://api.test" })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const mcp = new Client({ name: "bord-test", version: "0.0.1" })
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)])
  const connection = {
    mcp,
    close: async () => {
      await mcp.close()
      await server.close()
    },
  }
  open.push(connection)
  return connection
}

const TOOL_NAMES = [
  "block_task_with_question",
  "claim_task",
  "comment_on_issue",
  "complete_task",
  "create_issue",
  "create_task",
  "fail_task",
  "get_issue",
  "get_timeline",
  "list_inbox",
  "list_issues",
  "list_projects",
  "list_tasks",
  "release_task",
  "renew_task",
  "unblock_task",
  "update_issue",
  "wait_for_task",
  "whoami",
]

describe("bord MCP server", () => {
  it("registers every tool with a description", async () => {
    const { fetch } = router({})
    const { mcp } = await connect(fetch)

    const { tools } = await mcp.listTools()

    expect(tools.map((tool) => tool.name).sort()).toEqual(TOOL_NAMES)
    for (const tool of tools) {
      expect(tool.description, `${tool.name} needs a description`).toBeTruthy()
    }
  })

  it("whoami identifies the agent and its owner", async () => {
    const { fetch, calls } = router({
      "/api/v1/me": () =>
        json({ actor: AGENT, user: USER, projectScope: null }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({ name: "whoami", arguments: {} })

    expect(calls[0]!.url.pathname).toBe("/api/v1/me")
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer bord_ak_test")
    const text = textOf(result)
    expect(text).toContain("claude via ronin")
    expect(text).toContain("all projects")
    // Also returns the raw JSON as a second content block.
    expect(text).toContain('"agentName": "claude"')
  })

  it("list_issues passes filters and renders a compact list", async () => {
    const { fetch, calls } = router({
      "/api/v1/issues": () =>
        json({ items: [issue()], nextCursor: "cursor-2" }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({
      name: "list_issues",
      arguments: {
        project: ["API"],
        state: ["todo", "in_progress"],
        label: "type=bug",
        limit: 10,
      },
    })

    const url = calls[0]!.url
    expect(url.pathname).toBe("/api/v1/issues")
    expect(url.searchParams.get("project")).toBe("API")
    expect(url.searchParams.get("state")).toBe("todo,in_progress")
    expect(url.searchParams.get("label")).toBe("type=bug")
    expect(url.searchParams.get("limit")).toBe("10")
    const text = textOf(result)
    expect(text).toContain("API-12 [in_progress, priority high] Fix the thing")
    expect(text).toContain("cursor-2")
  })

  it("get_issue returns the issue with its tasks and relations", async () => {
    const { fetch, calls } = router({
      "/api/v1/issues/API-12": () => json(issue()),
      "/api/v1/issues/API-12/tasks": () => json({ items: [task()], nextCursor: null }),
      "/api/v1/issues/API-12/relations": () =>
        json({
          items: [
            {
              id: "01901234-5678-7000-8000-0000000000ee",
              type: "blocks",
              issue: { id: ID, key: "API-3", title: "Other", state: "todo" },
              createdBy: AGENT,
              createdAt: NOW,
            },
          ],
          nextCursor: null,
        }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({ name: "get_issue", arguments: { issue: "API-12" } })

    expect(calls.map((call) => call.url.pathname).sort()).toEqual([
      "/api/v1/issues/API-12",
      "/api/v1/issues/API-12/relations",
      "/api/v1/issues/API-12/tasks",
    ])
    const text = textOf(result)
    expect(text).toContain("tasks (1):")
    expect(text).toContain("202 [ready] Do the work")
    expect(text).toContain("blocks API-3 [todo] Other")
  })

  it("maps API errors to MCP tool errors with the API error code", async () => {
    const { fetch } = router({
      "/api/v1/tasks/202/claim": () =>
        json({ error: { code: "conflict", message: "lease already held" } }, 409),
    })
    const { mcp } = await connect(fetch)

    const result = (await mcp.callTool({
      name: "claim_task",
      arguments: { task: "202" },
    })) as { isError?: boolean }

    expect(result.isError).toBe(true)
    const text = textOf(result)
    expect(text).toContain("conflict")
    expect(text).toContain("lease already held")
  })

  it("reads the owner's inbox with an agent key", async () => {
    const { fetch, calls } = router({
      "/api/v1/inbox": () =>
        json({
          items: [
            {
              id: "01901234-5678-7000-8000-0000000000ff",
              userId: USER.id,
              kind: "needs_input",
              issueId: ID,
              issueKey: "API-12",
              issueTitle: "Fix the thing",
              actor: AGENT,
              summary: "claude asks: which region?",
              createdAt: NOW,
              readAt: null,
            },
          ],
          nextCursor: null,
        }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({
      name: "list_inbox",
      arguments: { unread: true },
    })

    expect(calls[0]!.url.pathname).toBe("/api/v1/inbox")
    expect(calls[0]!.url.searchParams.get("unread")).toBe("true")
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(
      "Bearer bord_ak_test"
    )
    expect(textOf(result)).toContain("needs_input API-12")
    expect(textOf(result)).toContain("which region?")
  })

  it("unblocks a task with an answer", async () => {
    const { fetch, calls } = router({
      "/api/v1/tasks/202/unblock": () =>
        json(task({ state: "ready", blocked: null })),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({
      name: "unblock_task",
      arguments: { task: "202", answer: "eu-west-1 is fine." },
    })

    expect(calls[0]!.url.pathname).toBe("/api/v1/tasks/202/unblock")
    expect(calls[0]!.init.method).toBe("POST")
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      answer: "eu-west-1 is fine.",
    })
    expect(textOf(result)).toContain("Unblocked task 202 [ready]")
  })

  it("waits for a task across calls until a person answers", async () => {
    const blocked = task({ state: "blocked", blocked: { kind: "question", reason: "which region?" } })
    let n = 0
    const { fetch, calls } = router({
      "/api/v1/tasks/202/wait": () =>
        ++n === 1
          ? json({ task: blocked, changed: false, reason: "timeout", replies: [], comments: [] })
          : json({
              task: task({ state: "claimed" }),
              changed: true,
              reason: "state",
              comments: [],
              replies: [
                {
                  id: "301",
                  body: "eu-west-1 is fine.",
                  author: { kind: "user", userId: USER.id, username: "ronin", displayName: "Ronin", boardActorId: `bord:user:${USER.id}` },
                  authorDisplay: "Ronin",
                  createdAt: NOW,
                  editedAt: null,
                },
              ],
            }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({ name: "wait_for_task", arguments: { task: "202", timeout_seconds: 600 } })

    expect(calls).toHaveLength(2)
    expect(calls[0]!.url.searchParams.get("while")).toBeNull()
    expect(calls[0]!.url.searchParams.get("timeout")).toBe("120")
    expect(calls[1]!.url.searchParams.get("while")).toBe("blocked")
    expect(textOf(result)).toContain("Task 202 is now claimed (was blocked).")
    expect(textOf(result)).toContain("Ronin")
    expect(textOf(result)).toContain("eu-west-1 is fine.")
  })

  it("renders timeline user ids as usernames and system writes as bord", async () => {
    const { fetch } = router({
      "/api/v1/issues/API-12/timeline": () =>
        json({
          items: [
            {
              kind: "issue_updated",
              id: "1",
              at: NOW,
              actor: { kind: "system", name: "bord", displayName: "bord" },
              changes: [
                { field: "state", from: "todo", to: "in_progress" },
                { field: "assigneeUserId", from: null, to: USER.id },
              ],
              note: "a task was claimed",
            },
          ],
          nextCursor: null,
        }),
      "/api/v1/users": () => json({ items: [USER], nextCursor: null }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({
      name: "get_timeline",
      arguments: { issue: "API-12" },
    })
    const readable = (
      result as { content: Array<{ text?: string }> }
    ).content[0]?.text

    expect(readable).toContain(
      "issue updated by bord: state: todo → in_progress; assignee: none → ronin (a task was claimed)"
    )
    expect(readable).not.toContain("unknown")
    expect(readable).not.toContain(USER.id)
  })

  it("says a 501 route is not implemented on this server yet", async () => {
    const { fetch } = router({
      "/api/v1/inbox": () =>
        json({ error: { code: "not_implemented", message: "route not implemented" } }, 501),
    })
    const { mcp } = await connect(fetch)

    const result = (await mcp.callTool({
      name: "list_inbox",
      arguments: { unread: true },
    })) as { isError?: boolean }

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("not implemented on this server yet")
  })
})
