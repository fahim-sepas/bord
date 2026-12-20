// End to end through runCli with a mocked fetch: parsing, requests, output,
// error codes and the claim-token store. No server needed.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { runCli } from "../src/main.ts"
import {
  ALICE_ID,
  AT,
  LATER,
  actor,
  alice,
  inboxItem,
  issue,
  me,
  page,
  ronin,
  task,
} from "./fixtures.ts"

type Call = {
  method: string
  path: string
  url: URL
  headers: Headers
  body: unknown
}

type Handler = (call: Call) => Response | Promise<Response>

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function apiError(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status)
}

function createMock(handler: Handler) {
  const calls: Call[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const rawBody = init?.body
    const body = typeof rawBody === "string" ? JSON.parse(rawBody) : undefined
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      url,
      headers: new Headers(init?.headers),
      body,
    }
    calls.push(call)
    return handler(call)
  }
  return { fetch: fetchImpl, calls }
}

let directory: string
let claimsFile: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bord-cli-"))
  claimsFile = join(directory, "claims.json")
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

type RunOptions = {
  env?: Record<string, string | undefined>
  stdin?: string
}

async function run(handler: Handler, argv: string[], options: RunOptions = {}) {
  const mock = createMock(handler)
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(argv, {
    env: {
      BORD_URL: "http://api.test",
      BORD_USER: "ronin",
      BORD_CLAIMS_FILE: claimsFile,
      ...options.env,
    },
    fetch: mock.fetch,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    readStdin: async () => options.stdin ?? "",
    now: () => Date.parse("2026-12-05T14:00:00.000Z"),
  })
  return {
    code,
    stdout: out.join("\n"),
    stderr: err.join("\n"),
    calls: mock.calls,
  }
}

function readClaims(): { claims: Record<string, unknown> } {
  return JSON.parse(readFileSync(claimsFile, "utf8")) as {
    claims: Record<string, unknown>
  }
}

describe("identity", () => {
  it("prints who the request acts as", async () => {
    const result = await run(() => json(me()), ["me"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("acting as   ronin (person)")
    expect(result.stdout).toContain("project     none (all projects)")
    expect(result.calls[0]?.path).toBe("/api/v1/me")
  })

  it("prints raw JSON with --json", async () => {
    const result = await run(() => json(me()), ["--json", "me"])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      user: { username: "ronin" },
    })
  })

  it("sends an agent key as a bearer token", async () => {
    const result = await run(() => json(me()), ["me"], {
      env: { BORD_USER: undefined, BORD_AGENT_KEY: "bord_ak_test" },
    })
    expect(result.code).toBe(0)
    expect(result.calls[0]?.headers.get("authorization")).toBe(
      "Bearer bord_ak_test"
    )
  })

  it("lets --as-user override an agent key", async () => {
    const result = await run(() => json(me()), ["--as-user", "bob", "me"], {
      env: { BORD_AGENT_KEY: "bord_ak_test" },
    })
    expect(result.code).toBe(0)
    expect(result.calls[0]?.headers.get("authorization")).toBeNull()
    expect(result.calls[0]?.headers.get("x-bord-user")).toBe("bob")
  })
})

describe("issues list", () => {
  it("sends filters and prints an aligned table", async () => {
    const result = await run(
      (call) => {
        if (call.path === "/api/v1/issues") return json(page([issue()]))
        if (call.path === "/api/v1/users") return json(page([ronin, alice]))
        return apiError(404, "not_found", "unexpected")
      },
      ["issues", "list", "--project", "API", "--state", "todo,in_progress"]
    )

    expect(result.code).toBe(0)
    const listCall = result.calls[0]
    expect(listCall?.path).toBe("/api/v1/issues")
    expect(listCall?.url.searchParams.get("project")).toBe("API")
    expect(listCall?.url.searchParams.get("state")).toBe("todo,in_progress")
    expect(result.stdout).toContain("!API-12")
    expect(result.stdout).toContain("ronin")
    expect(result.stdout).toContain("1 issue · 1 need input (!)")
  })

  it("prints the raw page with --json", async () => {
    const result = await run(
      () => json(page([issue()], "next-1")),
      ["issues", "list", "--json"]
    )
    expect(result.code).toBe(0)
    const body = JSON.parse(result.stdout) as {
      items: unknown[]
      nextCursor: string
    }
    expect(body.items).toHaveLength(1)
    expect(body.nextCursor).toBe("next-1")
  })
})

describe("issues show", () => {
  it("keeps going when sections are not implemented", async () => {
    const result = await run(
      (call) => {
        if (call.path === "/api/v1/issues/API-12") return json(issue())
        if (call.path === "/api/v1/users") return json(page([ronin]))
        if (call.path.endsWith("/relations")) {
          return apiError(501, "not_implemented", "relations")
        }
        if (call.path.endsWith("/tasks")) {
          return apiError(501, "not_implemented", "tasks")
        }
        if (call.path.endsWith("/timeline")) {
          return apiError(501, "not_implemented", "timeline")
        }
        return apiError(404, "not_found", call.path)
      },
      ["issues", "show", "API-12"]
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("API-12  Exchange agent keys")
    expect(
      result.stdout.match(/not implemented on this server yet/g)
    ).toHaveLength(3)
  })

  it("lists unavailable sections in --json output", async () => {
    const result = await run(
      (call) => {
        if (call.path === "/api/v1/issues/API-12") return json(issue())
        return apiError(501, "not_implemented", "later")
      },
      ["issues", "show", "API-12", "--json"]
    )
    expect(result.code).toBe(0)
    const body = JSON.parse(result.stdout) as {
      issue: { key: string }
      notImplemented: string[]
    }
    expect(body.issue.key).toBe("API-12")
    expect(body.notImplemented).toEqual(["relations", "tasks", "timeline"])
  })
})

describe("issues timeline", () => {
  it("prints the timeline only, with system actors and resolved user ids", async () => {
    const result = await run(
      (call) => {
        if (call.path === "/api/v1/issues/API-12/timeline") {
          return json(
            page([
              {
                kind: "issue_updated",
                id: "1",
                at: AT,
                actor: { kind: "system", name: "bord", displayName: "bord" },
                changes: [
                  { field: "state", from: "todo", to: "in_progress" },
                  { field: "assigneeUserId", from: null, to: ALICE_ID },
                ],
                note: "a task was claimed",
              },
            ])
          )
        }
        if (call.path === "/api/v1/users") return json(page([ronin, alice]))
        return apiError(404, "not_found", call.path)
      },
      ["issues", "timeline", "API-12"]
    )

    expect(result.code).toBe(0)
    expect(result.stdout).toContain("bord  issue updated")
    expect(result.stdout).toContain("assignee: none → alice")
    expect(result.stdout).toContain("(a task was claimed)")
    expect(result.stdout).not.toContain("unknown")
    expect(result.stdout).not.toContain(ALICE_ID)
  })

  it("prints the raw page with --json", async () => {
    const result = await run(
      () => json(page([], null)),
      ["issues", "timeline", "API-12", "--json"]
    )
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ items: [], nextCursor: null })
  })
})

describe("issues create and update", () => {
  it("reads a description from stdin", async () => {
    const result = await run(
      (call) =>
        call.path === "/api/v1/users"
          ? json(page([ronin]))
          : json(issue(), 201),
      [
        "issues",
        "create",
        "--project",
        "API",
        "--title",
        "Spec",
        "--description",
        "-",
      ],
      { stdin: "## Context\nBody\n\n" }
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Created API-12")
    expect(result.calls[0]?.body).toMatchObject({
      project: "API",
      title: "Spec",
      description: "## Context\nBody",
    })
  })

  it("resolves an assignee username to a user id", async () => {
    const result = await run(
      (call) => {
        if (call.path === "/api/v1/users") return json(page([ronin, alice]))
        if (call.path === "/api/v1/issues/API-12") {
          return json(issue({ assigneeUserId: ALICE_ID }))
        }
        return apiError(404, "not_found", call.path)
      },
      ["issues", "update", "API-12", "--assignee", "alice"]
    )
    expect(result.code).toBe(0)
    const patch = result.calls.find((call) => call.method === "PATCH")
    expect(patch?.body).toEqual({ assigneeUserId: ALICE_ID })
    expect(result.stdout).toContain("Updated API-12 (assignee)")
  })

  it("refuses an update with nothing to change", async () => {
    const result = await run(
      () => json(issue()),
      ["issues", "update", "API-12"]
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("nothing to update")
    expect(result.calls).toHaveLength(0)
  })
})

describe("tasks", () => {
  const claimed = {
    task: task("1843", { state: "claimed" }),
    epoch: 2,
    token: "secret-token",
    until: LATER,
  }

  it("keeps the token out of diagnostics when the claim store cannot be written", async () => {
    const env = { BORD_CLAIMS_FILE: directory }
    const args = ["tasks", "claim", "1843"]
    const result = await run(() => json(claimed), args, { env })
    expect(result.stderr).not.toContain(claimed.token)
    expect(result.stderr).toContain("could not save the claim")
    expect(result.stdout).not.toContain("claim saved")
    expect(result.code).not.toBe(0)

    const raw = await run(() => json(claimed), [...args, "--json"], { env })
    expect(raw.stderr).not.toContain(claimed.token)
    expect(JSON.parse(raw.stdout).token).toBe(claimed.token)
  })

  it("saves the claim token and reuses it on complete", async () => {
    const env = { BORD_USER: undefined, BORD_AGENT_KEY: "bord_ak_test" }

    const claim = await run(() => json(claimed), ["tasks", "claim", "1843"], {
      env,
    })
    expect(claim.code).toBe(0)
    expect(claim.stdout).toContain("Claimed task 1843 (epoch 2)")
    const stored = readClaims().claims
    const key = Object.keys(stored).find((entry) => entry.endsWith("|1843"))
    expect(key).toMatch(/^http:\/\/api\.test\|agent:[0-9a-f]{12}\|1843$/)
    expect(key === undefined ? undefined : stored[key]).toMatchObject({
      token: "secret-token",
      epoch: 2,
    })

    const complete = await run(
      () => json(task("1843", { state: "completed", result: "proof" })),
      ["tasks", "complete", "1843", "proof"],
      { env }
    )
    expect(complete.code).toBe(0)
    expect(complete.stdout).toContain("Completed task 1843")
    expect(complete.calls[0]?.body).toEqual({
      epoch: 2,
      token: "secret-token",
      result: "proof",
    })
    expect(readClaims().claims).toEqual({})
  })

  it("explains what to do without a saved claim", async () => {
    const result = await run(
      () => json(task("1843")),
      ["tasks", "complete", "1843", "proof"]
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('run "bord tasks claim 1843" first')
  })

  it("claim-next skips tasks another agent won", async () => {
    const result = await run(
      (call) => {
        if (call.path === "/api/v1/issues/API-12/tasks") {
          return json(page([task("1"), task("2")]))
        }
        if (call.path === "/api/v1/tasks/1/claim") {
          return apiError(409, "conflict", "already claimed")
        }
        if (call.path === "/api/v1/tasks/2/claim") {
          return json({
            task: task("2", { state: "claimed" }),
            epoch: 1,
            token: "tok-2",
            until: LATER,
          })
        }
        return apiError(404, "not_found", call.path)
      },
      ["tasks", "claim-next", "--issue", "API-12"]
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Claimed task 2")
    expect(readClaims().claims).toHaveProperty(`http://api.test|user:ronin|2`)
  })

  it("exits 1 when nothing is ready", async () => {
    const result = await run(
      () => json(page([])),
      ["tasks", "claim-next", "--issue", "API-12"]
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toContain("no ready tasks to claim on API-12")
  })

  it("prints a friendly 501 message", async () => {
    const result = await run(
      () => apiError(501, "not_implemented", "listTasks"),
      ["tasks", "list", "API-12"]
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toBe(
      "not_implemented: not implemented on this server yet"
    )
  })

  it("unblocks with --answer", async () => {
    const result = await run(
      () => json(task("1843", { state: "ready" })),
      ["tasks", "unblock", "1843", "--answer", "Land it on main."]
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Unblocked task 1843 (ready)")
    expect(result.calls[0]?.body).toEqual({ answer: "Land it on main." })
  })
})

describe("tasks wait", () => {
  it("keeps waiting until the task changes, then prints the answer", async () => {
    let n = 0
    const result = await run(
      () =>
        ++n === 1
          ? json({ task: task("1843", { state: "blocked" }), changed: false, reason: "timeout", replies: [], comments: [] })
          : json({
              task: task("1843", { state: "claimed" }),
              changed: true,
              reason: "state",
              comments: [],
              replies: [
                {
                  id: "1900",
                  body: "Per-user, 60/min",
                  author: actor,
                  authorDisplay: "alice",
                  createdAt: AT,
                  editedAt: null,
                },
              ],
            }),
      ["tasks", "wait", "1843", "--timeout", "10m"]
    )
    expect(result.code).toBe(0)
    expect(result.calls).toHaveLength(2)
    expect(result.calls[0]?.path).toBe("/api/v1/tasks/1843/wait")
    expect(result.calls[0]?.url.searchParams.get("timeout")).toBe("120")
    expect(result.calls[0]?.url.searchParams.get("while")).toBeNull()
    expect(result.calls[1]?.url.searchParams.get("while")).toBe("blocked")
    expect(result.stdout).toContain("Task 1843 is now claimed (was blocked)")
    expect(result.stdout).toContain("Per-user, 60/min")
  })

  it("exits 1 when nothing changes in time", async () => {
    const result = await run(
      () => json({ task: task("1843", { state: "blocked" }), changed: false, reason: "timeout", replies: [], comments: [] }),
      ["tasks", "wait", "1843", "--timeout", "1s", "--while", "blocked"]
    )
    expect(result.code).toBe(1)
    expect(result.stdout).toContain("Task 1843 is still blocked")
    expect(result.stderr).toContain("nothing changed within 1s")
    expect(result.calls[0]?.url.searchParams.get("timeout")).toBe("1")
  })

  it("refuses a bad --timeout or --while", async () => {
    expect((await run(() => json({}), ["tasks", "wait", "1843", "--timeout", "soon"])).code).toBe(2)
    expect((await run(() => json({}), ["tasks", "wait", "1843", "--while", "done"])).code).toBe(2)
  })
})

describe("inbox", () => {
  it("lists items and marks everything read", async () => {
    const list = await run(() => json(page([inboxItem()])), ["inbox"])
    expect(list.code).toBe(0)
    expect(list.stdout).toContain("needs_input")
    expect(list.stdout).toContain("1 item · 1 unread")

    const read = await run(
      () => json({ updated: 2 }),
      ["inbox", "read", "--all"]
    )
    expect(read.code).toBe(0)
    expect(read.stdout).toBe("2 items marked read.")
    expect(read.calls[0]?.body).toEqual({ read: true })
  })
})

describe("errors and help", () => {
  it("maps api errors to code: message and exit 1", async () => {
    const result = await run(
      () => apiError(401, "unauthorized", "no credentials"),
      ["me"]
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toBe("unauthorized: no credentials")
  })

  it("reports usage errors with exit 2", async () => {
    const unknown = await run(() => json({}), ["nope"])
    expect(unknown.code).toBe(2)
    expect(unknown.stderr).toContain('unknown command "nope"')

    const missing = await run(
      () => json({}),
      ["issues", "create", "--project", "API"]
    )
    expect(missing.code).toBe(2)
    expect(missing.stderr).toContain("error: missing --title")
    expect(missing.calls).toHaveLength(0)

    const badFlag = await run(() => json({}), ["issues", "list", "--nope"])
    expect(badFlag.code).toBe(2)
    expect(badFlag.stderr).toContain("Unknown option")
  })

  it("explains the agent workflow in root help", async () => {
    const result = await run(() => json({}), [])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Agent workflow")
    expect(result.stdout).toContain("bord tasks claim <taskId>")
    expect(result.calls).toHaveLength(0)
  })

  it("lists subcommands for a group", async () => {
    const result = await run(() => json({}), ["issues", "--help"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Subcommands:")
    expect(result.stdout).toContain("create")
  })

  it("prints the version", async () => {
    const result = await run(() => json({}), ["--version"])
    expect(result.code).toBe(0)
    expect(result.stdout).toBe("0.0.1")
  })

  it("explains an unreachable API", async () => {
    const errors: string[] = []
    const code = await runCli(["me"], {
      env: {
        BORD_URL: "http://api.test",
        BORD_USER: "ronin",
        BORD_CLAIMS_FILE: claimsFile,
      },
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: new Error("connect ECONNREFUSED"),
        })
      },
      stdout: () => {},
      stderr: (text) => errors.push(text),
    })
    expect(code).toBe(1)
    expect(errors.join("\n")).toContain("cannot reach http://api.test")
    expect(errors.join("\n")).toContain("ECONNREFUSED")
  })

  it("requires credentials before any request", async () => {
    const result = await run(() => json(me()), ["me"], {
      env: { BORD_USER: undefined, BORD_AGENT_KEY: undefined },
    })
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("no credentials")
    expect(result.calls).toHaveLength(0)
  })
})
