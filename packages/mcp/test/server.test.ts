import { createBordClient } from "@bord/sdk"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import vm from "node:vm"
import { afterEach, describe, expect, it } from "vitest"
import { renderBordApp } from "../src/apps.ts"
import { createBordMcpServer } from "../src/index.ts"
import { readConfig } from "../src/config.ts"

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
    createdBy: {
      ...AGENT,
      kind: "user",
      userId: USER.id,
      username: "ronin",
      displayName: "Ronin",
    },
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  }
}

function task(overrides: Record<string, unknown> = {}) {
  const { kind: _kind, ...user } = {
    ...AGENT,
    kind: "user",
    userId: USER.id,
    username: "ronin",
    displayName: "Ronin",
  }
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
    if (!handler)
      return json(
        {
          error: {
            code: "not_found",
            message: `no mock for ${call.url.pathname}`,
          },
        },
        404
      )
    return handler(call)
  }
  return { fetch: fetchImpl, calls }
}

function textOf(result: unknown): string {
  const content =
    (result as { content?: Array<{ type: string; text?: string }> }).content ??
    []
  return content.map((block) => block.text ?? "").join("\n")
}

const open: Array<{ close: () => Promise<void> }> = []

afterEach(async () => {
  await Promise.all(
    open.splice(0).map((connection) => connection.close().catch(() => {}))
  )
})

async function connect(fetchImpl: typeof fetch) {
  const client = createBordClient({
    baseUrl: "http://api.test",
    agentKey: "bord_ak_test",
    fetch: fetchImpl,
  })
  const server = createBordMcpServer({
    client,
    baseUrl: "http://api.test",
    webUrl: "http://web.test",
  })
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  const mcp = new Client({ name: "bord-test", version: "0.0.1" })
  await Promise.all([
    server.connect(serverTransport),
    mcp.connect(clientTransport),
  ])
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
  "get_pulse",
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
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(
      "Bearer bord_ak_test"
    )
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
      "/api/v1/issues/API-12/tasks": () =>
        json({ items: [task()], nextCursor: null }),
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

    const result = await mcp.callTool({
      name: "get_issue",
      arguments: { issue: "API-12" },
    })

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
        json(
          { error: { code: "conflict", message: "lease already held" } },
          409
        ),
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

  it("guides agents to handle an answer that arrived before the wait", async () => {
    const { fetch, calls } = router({
      "/api/v1/tasks/202/block": () => json(task({ state: "blocked" })),
      "/api/v1/tasks/202/wait": () =>
        json({ task: task({ state: "ready" }), changed: true, reason: "state", replies: [], comments: [] }),
    })
    const { mcp } = await connect(fetch)
    const blocked = await mcp.callTool({
      name: "block_task_with_question",
      arguments: { task: "202", question: "Which region?" },
    })
    expect(textOf(blocked)).toContain('while="blocked"')
    const result = await mcp.callTool({
      name: "wait_for_task",
      arguments: { task: "202", while: "blocked" },
    })
    expect(calls[1]!.url.searchParams.get("while")).toBe("blocked")
    expect(textOf(result)).toContain("Task 202 is now ready (was blocked).")
  })

  it("waits for a task across calls until a person answers", async () => {
    const blocked = task({
      state: "blocked",
      blocked: { kind: "question", reason: "which region?" },
    })
    let n = 0
    const { fetch, calls } = router({
      "/api/v1/tasks/202/wait": () =>
        ++n === 1
          ? json({
              task: blocked,
              changed: false,
              reason: "timeout",
              replies: [],
              comments: [],
            })
          : json({
              task: task({ state: "claimed" }),
              changed: true,
              reason: "state",
              comments: [],
              replies: [
                {
                  id: "301",
                  body: "eu-west-1 is fine.",
                  author: {
                    kind: "user",
                    userId: USER.id,
                    username: "ronin",
                    displayName: "Ronin",
                    boardActorId: `bord:user:${USER.id}`,
                  },
                  authorDisplay: "Ronin",
                  createdAt: NOW,
                  editedAt: null,
                },
              ],
            }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({
      name: "wait_for_task",
      arguments: { task: "202", timeout_seconds: 600 },
    })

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
    const readable = (result as { content: Array<{ text?: string }> })
      .content[0]?.text

    expect(readable).toContain(
      "issue updated by bord: state: todo → in_progress; assignee: none → ronin (a task was claimed)"
    )
    expect(readable).not.toContain("unknown")
    expect(readable).not.toContain(USER.id)
  })

  it("returns the live fleet pulse with ready tasks and human bottlenecks", async () => {
    const { fetch, calls } = router({
      "/api/v1/pulse": () =>
        json({
          generatedAt: NOW,
          summary: {
            activeLeases: 1,
            blockedQuestions: 1,
            awaitingApproval: 0,
            readyReview: 1,
            failedTasks: 0,
            readyTasks: 1,
            waitingTasks: 1,
            completedTasks: 2,
            autonomyPercent: 80,
          },
          attention: [
            {
              id: "question:202",
              kind: "question",
              leverage: 2,
              waitingSince: NOW,
              issue: {
                id: ID,
                key: "API-12",
                title: "Fix the thing",
                state: "in_progress",
                priority: "high",
                projectId: "01901234-5678-7000-8000-0000000000cc",
                projectKey: "API",
                assigneeUserId: USER.id,
                labels: ["type=bug"],
                dueDate: null,
                updatedAt: NOW,
              },
              task: task({
                state: "blocked",
                blocked: { kind: "question", reason: "REST or GraphQL?" },
              }),
              completedTasks: [],
            },
          ],
          agents: [],
          readyQueue: [
            {
              task: task({ id: "203", text: "Write integration tests" }),
              issue: {
                id: ID,
                key: "API-12",
                title: "Fix the thing",
                state: "in_progress",
                priority: "high",
                projectId: "01901234-5678-7000-8000-0000000000cc",
                projectKey: "API",
                assigneeUserId: USER.id,
                labels: ["type=bug"],
                dueDate: null,
                updatedAt: NOW,
              },
              downstreamCount: 1,
            },
          ],
        }),
    })
    const { mcp } = await connect(fetch)

    const result = await mcp.callTool({
      name: "get_pulse",
      arguments: { project: "API" },
    })

    expect(calls[0]?.url.searchParams.get("project")).toBe("API")
    const out = textOf(result)
    expect(out).toContain("autonomy 80%")
    expect(out).toContain("Write integration tests")
    expect(out).toContain("unlocks 1")
    expect(out).toContain("[question] API-12")
  })

  it("says a 501 route is not implemented on this server yet", async () => {
    const { fetch } = router({
      "/api/v1/inbox": () =>
        json(
          {
            error: {
              code: "not_implemented",
              message: "route not implemented",
            },
          },
          501
        ),
    })
    const { mcp } = await connect(fetch)

    const result = (await mcp.callTool({
      name: "list_inbox",
      arguments: { unread: true },
    })) as { isError?: boolean }

    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("not implemented on this server yet")
  })

  it("points get_issue, list_tasks and get_pulse at MCP App views", async () => {
    const { fetch } = router({})
    const { mcp } = await connect(fetch)

    const { tools } = await mcp.listTools()
    const uiOf = (name: string) =>
      (
        tools.find((tool) => tool.name === name)?._meta as
          { ui?: { resourceUri?: string } } | undefined
      )?.ui?.resourceUri

    expect(uiOf("get_issue")).toBe("ui://bord/issue.html")
    expect(uiOf("list_tasks")).toBe("ui://bord/tasks.html")
    expect(uiOf("get_pulse")).toBe("ui://bord/pulse.html")
    expect(uiOf("claim_task")).toBeUndefined()
    // Older hosts read the flat key.
    expect(
      tools.find((tool) => tool.name === "get_pulse")?._meta?.["ui/resourceUri"]
    ).toBe("ui://bord/pulse.html")
  })

  it("serves each view as a self-contained mcp-app HTML resource", async () => {
    const { fetch, calls } = router({})
    const { mcp } = await connect(fetch)

    const { resources } = await mcp.listResources()
    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      "ui://bord/issue.html",
      "ui://bord/pulse.html",
      "ui://bord/tasks.html",
    ])

    for (const view of ["issue", "pulse", "tasks"]) {
      const { contents } = await mcp.readResource({
        uri: `ui://bord/${view}.html`,
      })
      const [content] = contents as Array<{ mimeType?: string; text?: string }>
      expect(content?.mimeType).toBe("text/html;profile=mcp-app")
      const html = content?.text ?? ""
      expect(html).toContain(`{"view":"${view}","webUrl":"http://web.test"}`)
      // No network: nothing loads from outside the page.
      expect(html).not.toMatch(/<(script|link|img)[^>]+(src|href)=/i)
      // The inline script at least parses.
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
        (m) => m[1]!
      )
      expect(scripts).toHaveLength(1)
      expect(() => new Function(scripts[0]!)).not.toThrow()
    }
    // Reading a view never calls the bord api.
    expect(calls).toHaveLength(0)
  })

  it("links people to the web app beside the dev api unless BORD_WEB_URL says otherwise", () => {
    const key = { BORD_AGENT_KEY: "bord_ak_x" }
    expect(readConfig(key).webUrl).toBe("http://localhost:3000")
    expect(
      readConfig({ ...key, BORD_URL: "https://bord.example.com/" }).webUrl
    ).toBe("https://bord.example.com")
    expect(
      readConfig({
        ...key,
        BORD_URL: "https://api.example.com",
        BORD_WEB_URL: "https://bord.example.com",
      }).webUrl
    ).toBe("https://bord.example.com")
  })

  // ── MCP App views ───────────────────────────────────────────────────────
  // The view is a self-contained HTML page, so its render helpers are only
  // reachable by running the inline script. A tiny fake DOM is enough: these
  // tests call the exported helpers directly instead of driving the page.
  type ToolReply = { result?: unknown; error?: { message: string } }

  type AppHarness = {
    S: {
      caps: Record<string, boolean>
      data: any
      drafts: Record<string, string>
      busy: Record<string, boolean>
      done: Record<string, string>
      errors: Record<string, string | null>
      answered: Record<string, any>
    }
    taskRow: (task: any, issueKey: string) => string
    answerBox: (task: any, issueKey: string) => string
    attentionCard: (item: any) => string
    click: (dataset: Record<string, string>) => void
    posted: Array<any>
  }

  function loadApp(
    view: "issue" | "tasks" | "pulse",
    reply?: (message: any) => ToolReply | undefined
  ): AppHarness {
    const html = renderBordApp(view, "http://web.test")
    const config = html.match(
      /<script id="bord-config"[^>]*>([\s\S]*?)<\/script>/
    )![1]!
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!
    const listeners: Record<string, (event: any) => void> = {}
    const posted: Array<any> = []

    const app = {
      innerHTML: "",
      querySelector: (_selector: string): any => null,
      querySelectorAll: (_selector: string): Array<any> => [],
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners[type] = listener
      },
    }
    const parent = {
      postMessage: (message: any) => {
        posted.push(message)
        const response =
          message.method === "tools/call" ? reply?.(message) : undefined
        if (!response) return
        Promise.resolve().then(() => {
          listeners.message?.({
            source: parent,
            data: { jsonrpc: "2.0", id: message.id, ...response },
          })
        })
      },
    }
    const window = {
      parent,
      addEventListener: (type: string, listener: (event: any) => void) => {
        listeners[type] = listener
      },
      open: () => {},
    }
    const document = {
      getElementById: (id: string) =>
        id === "bord-config"
          ? { textContent: config }
          : id === "app"
            ? app
            : null,
      createElement: () => ({ style: {}, id: "", textContent: "" }),
      documentElement: {
        setAttribute: () => {},
        style: { setProperty: () => {} },
        getBoundingClientRect: () => ({ height: 0 }),
      },
      head: { appendChild: () => {} },
      body: {},
      activeElement: null,
      hidden: false,
    }

    const context = vm.createContext({
      document,
      window,
      CSS: { escape: (value: string) => value },
      setInterval: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
      IntersectionObserver: class {
        observe() {}
      },
      ResizeObserver: class {
        observe() {}
      },
    })
    // Expose the closures these tests need, then run the normal app script.
    const instrumented = script.replace(
      /\}\)\(\)\s*$/,
      "globalThis.__bord = { S, taskRow, answerBox, attentionCard }\n})()"
    )
    vm.runInContext(instrumented, context)
    const api = (context as { __bord: any }).__bord
    return {
      S: api.S,
      taskRow: api.taskRow,
      answerBox: api.answerBox,
      attentionCard: api.attentionCard,
      click: (dataset) => {
        listeners.click?.({
          preventDefault: () => {},
          target: { closest: () => ({ dataset }) },
        })
      },
      posted,
    }
  }

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  const blockedTask = (overrides: Record<string, unknown> = {}) =>
    task({
      state: "blocked",
      blocked: { kind: "question", reason: "REST or GraphQL?" },
      ...overrides,
    })

  const failedTask = (overrides: Record<string, unknown> = {}) =>
    task({
      state: "failed",
      reason: "tests failed in CI",
      needs: ["201"],
      ...overrides,
    })

  const attentionItem = (overrides: Record<string, unknown> = {}) => ({
    id: "question:202",
    kind: "question",
    task: blockedTask(),
    issue: { key: "API-12" },
    ...overrides,
  })

  for (const view of ["issue", "tasks"] as const) {
    describe(`bord MCP App (${view} view)`, () => {
      it("shows approval tasks with an approval pill and action bar, not an answer box", () => {
        const app = loadApp(view)
        const approval = app.taskRow(
          blockedTask({
            awaitingApproval: true,
            blocked: { kind: "approval", reason: "Needs a person" },
          }),
          "API-12"
        )

        expect(approval).toContain("Awaiting approval")
        expect(approval.match(/Awaiting approval/g)).toHaveLength(1)
        expect(approval).not.toContain("Needs input")
        expect(approval).toContain('data-act="open" data-path="/focus"')
        expect(approval).toContain("Review &amp; approve in bord")
        expect(approval).toContain("Approving is a person-only action")
        expect(approval).not.toContain('data-act="answer"')
        expect(approval).not.toContain("<textarea")

        const question = app.taskRow(blockedTask(), "API-12")
        expect(question).toContain("Needs input")
        expect(question).toContain("REST or GraphQL?")
        expect(question).toContain('data-act="answer"')
        expect(question).not.toContain("Awaiting approval")
      })

      it("pins an answered question only after unblock_task succeeds", async () => {
        const app = loadApp(view, (message) =>
          message.params?.name === "unblock_task"
            ? { result: { content: [] } }
            : undefined
        )
        app.S.caps.message = true
        const item = attentionItem()
        app.S.data = { attention: [item] }
        app.S.drafts["answer:202"] = "Use REST"

        app.click({ act: "answer", task: "202", issue: "API-12" })
        // Still in flight: nothing may be pinned yet.
        expect(app.S.answered["202"]).toBeUndefined()

        await flush()
        expect(app.S.answered["202"]).toBe(item)
        expect(app.S.done["answer:202"]).toBe("Answered")
        expect(
          app.posted.some(
            (message) =>
              message.method === "tools/call" &&
              message.params?.name === "unblock_task"
          )
        ).toBe(true)
      })

      it("does not pin an answered question when unblock_task fails", async () => {
        const app = loadApp(view, () => ({
          error: { message: "unblock failed" },
        }))
        app.S.caps.message = true
        app.S.data = { attention: [attentionItem()] }
        app.S.drafts["answer:202"] = "Use REST"

        app.click({ act: "answer", task: "202", issue: "API-12" })
        await flush()

        expect(app.S.answered["202"]).toBeUndefined()
        expect(app.S.errors["answer:202"]).toBe("unblock failed")
      })

      it("does not pin an answered question when the host cannot message", async () => {
        const app = loadApp(view, () => ({ result: { content: [] } }))
        app.S.caps.message = false
        app.S.data = { attention: [attentionItem()] }
        app.S.drafts["answer:202"] = "Use REST"

        app.click({ act: "answer", task: "202", issue: "API-12" })
        await flush()

        expect(app.S.answered["202"]).toBeUndefined()
      })
    })
  }

  it("dismisses a pinned answer", async () => {
    const app = loadApp("issue", () => ({ result: { content: [] } }))
    app.S.caps.message = true
    const item = attentionItem()
    app.S.data = { attention: [item] }
    app.S.drafts["answer:202"] = "Use REST"

    app.click({ act: "answer", task: "202", issue: "API-12" })
    await flush()
    expect(app.S.answered["202"]).toBe(item)

    expect(app.answerBox(item.task, "API-12")).toContain('data-act="dismiss"')
    app.click({ act: "dismiss", task: "202" })
    expect(app.S.answered["202"]).toBeUndefined()
  })

  it("keeps failed task reopen person-only in Bord and never tells agents to create a replacement", async () => {
    const { fetch, calls } = router({})
    const { mcp } = await connect(fetch)

    const { tools } = await mcp.listTools()
    expect(tools.some((tool) => /reopen/i.test(tool.name))).toBe(false)
    const byName = (name: string) =>
      tools.find((tool) => tool.name === name)?.description ?? ""
    expect(byName("fail_task")).toContain("person-only in-place reopen")
    expect(byName("fail_task")).toContain("must not create a replacement")
    expect(byName("fail_task")).toContain("claim that same task id")
    expect(byName("create_task")).toContain("Never create a replacement task")

    const { contents } = await mcp.readResource({
      uri: "ui://bord/pulse.html",
    })
    const html =
      (contents as Array<{ text?: string }>)[0]?.text ?? ""
    expect(html).not.toMatch(/fresh task/i)
    expect(html).not.toContain("Ask agent to retry")
    expect(html).not.toMatch(/create the new task/i)
    expect(calls).toHaveLength(0)
  })

  for (const view of ["issue", "tasks"] as const) {
    it(`routes failed task recovery to in-place reopen in Bord (${view} view)`, async () => {
      const app = loadApp(view, () => undefined)
      const row = app.taskRow(failedTask(), "API-12")

      expect(row).toContain("tests failed in CI")
      expect(row).toContain('data-act="open" data-path="/focus"')
      expect(row).toContain("Reopen in bord")
      expect(row).toContain("same task in place")
      expect(row).toContain("Only a person can reopen it")
      expect(row).toContain("hand off task #202 to an agent to claim")
      expect(row).not.toContain('data-act="msg"')
      expect(row).not.toContain("Ask agent to retry")
      expect(row).not.toContain("<textarea")

      app.click({ act: "open", path: "/focus" })
      expect(app.posted).toContainEqual(
        expect.objectContaining({
          jsonrpc: "2.0",
          method: "ui/open-link",
          params: { url: "http://web.test/focus" },
        })
      )
      expect(app.posted.some((message) => message.method === "ui/message")).toBe(
        false
      )
    })

    it(`hands off the same reopened task ID for claim (${view} view)`, async () => {
      const app = loadApp(view, () => undefined)
      app.S.caps.message = true
      const ready = app.taskRow(task({ id: "202", state: "ready" }), "API-12")

      expect(ready).toContain('data-act="dispatch" data-task="202"')
      expect(ready).toContain('data-issue="API-12"')

      app.click({
        act: "dispatch",
        task: "202",
        issue: "API-12",
        title: "Do the work",
      })
      await flush()
      const message = app.posted.find(
        (posted) => posted.method === "ui/message"
      )
      const text = message?.params?.content?.[0]?.text ?? ""
      expect(text).toContain("bord task 202")
      expect(text).toContain("claim the task")
      expect(text).not.toMatch(/create (a|the) (new|replacement) task/i)
    })
  }

  it("routes failed pulse attention to in-place reopen in Bord, not an agent retry", async () => {
    const app = loadApp("pulse", () => undefined)
    const html = app.attentionCard({
      id: "failed:202",
      kind: "failed",
      task: failedTask(),
      issue: { key: "API-12", title: "Fix the thing" },
      waitingSince: NOW,
    })

    expect(html).toContain("tests failed in CI")
    expect(html).toContain('data-act="open" data-path="/focus"')
    expect(html).toContain("Reopen in bord")
    expect(html).toContain("same task in place")
    expect(html).toContain("Only a person can reopen it")
    expect(html).toContain("hand off task #202 to an agent to claim")
    expect(html).not.toContain('data-act="msg"')
    expect(html).not.toContain("Ask agent to retry")
    expect(html).not.toContain("<textarea")
    expect(html).not.toMatch(/fresh task/i)
  })
})
