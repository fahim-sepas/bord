// Projects commands through runCli with a mocked fetch: request bodies, key
// validation, approval toggling, archive/restore and error surfacing.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { runCli } from "../src/main.ts"
import { project } from "./fixtures.ts"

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

let directory: string
let claimsFile: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bord-cli-projects-"))
  claimsFile = join(directory, "claims.json")
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

async function run(handler: Handler, argv: string[]) {
  const calls: Call[] = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const rawBody = init?.body
    const call: Call = {
      method: init?.method ?? "GET",
      path: url.pathname,
      url,
      headers: new Headers(init?.headers),
      body: typeof rawBody === "string" ? JSON.parse(rawBody) : undefined,
    }
    calls.push(call)
    return handler(call)
  }
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(argv, {
    env: {
      BORD_URL: "http://api.test",
      BORD_USER: "ronin",
      BORD_CLAIMS_FILE: claimsFile,
    },
    fetch: fetchImpl,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    readStdin: async () => "",
  })
  return {
    code,
    stdout: out.join("\n"),
    stderr: err.join("\n"),
    calls,
  }
}

describe("projects create", () => {
  it("uppercases the key and sends the approval flag", async () => {
    const result = await run(
      () => json(project({ requireAgentTaskApproval: true }), 201),
      [
        "projects",
        "create",
        "api",
        "--name",
        "API Gateway",
        "--require-approval",
      ]
    )

    expect(result.code).toBe(0)
    expect(result.calls).toHaveLength(1)
    expect(result.calls[0]?.method).toBe("POST")
    expect(result.calls[0]?.path).toBe("/api/v1/projects")
    expect(result.calls[0]?.body).toEqual({
      key: "API",
      name: "API Gateway",
      requireAgentTaskApproval: true,
    })
    expect(result.stdout).toContain("Created API  API Gateway")
    expect(result.stdout).toContain("agent approval on")
  })

  it("rejects an invalid key before any request", async () => {
    const result = await run(
      () => json(project(), 201),
      ["projects", "create", "1api", "--name", "Bad"]
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('invalid project key "1api"')
    expect(result.stderr).toContain("starting with a letter")
    expect(result.calls).toHaveLength(0)
  })

  it("prints the raw project with --json", async () => {
    const result = await run(
      () => json(project(), 201),
      ["projects", "create", "api", "--name", "API Gateway", "--json"]
    )
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      key: "API",
      name: "API Gateway",
    })
  })

  it("surfaces an admin-only 403 readably", async () => {
    const result = await run(
      () => apiError(403, "forbidden", "admins only"),
      ["projects", "create", "api", "--name", "API Gateway"]
    )
    expect(result.code).toBe(1)
    expect(result.stderr).toBe("forbidden: admins only")
  })
})

describe("projects update", () => {
  it("sends only the fields that changed", async () => {
    const result = await run(
      () => json(project({ name: "API v2" })),
      [
        "projects",
        "update",
        "API",
        "--name",
        "API v2",
        "--description",
        "Fresh docs",
      ]
    )

    expect(result.code).toBe(0)
    expect(result.calls[0]?.method).toBe("PATCH")
    expect(result.calls[0]?.path).toBe("/api/v1/projects/API")
    expect(result.calls[0]?.body).toEqual({
      name: "API v2",
      description: "Fresh docs",
    })
    expect(result.stdout).toContain("Updated API (name, description)")
  })

  it("refuses an update with nothing to change", async () => {
    const result = await run(
      () => json(project()),
      ["projects", "update", "API"]
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("nothing to update")
    expect(result.calls).toHaveLength(0)
  })

  it("refuses a blank --name on update", async () => {
    const result = await run(
      () => json(project()),
      ["projects", "update", "API", "--name", "  "]
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("--name can't be empty")
    expect(result.calls).toHaveLength(0)
  })

  it("toggles the approval gate both ways", async () => {
    const on = await run(
      () => json(project({ requireAgentTaskApproval: true })),
      ["projects", "update", "API", "--require-approval"]
    )
    expect(on.code).toBe(0)
    expect(on.calls[0]?.body).toEqual({ requireAgentTaskApproval: true })

    const off = await run(
      () => json(project({ requireAgentTaskApproval: false })),
      ["projects", "update", "API", "--no-require-approval"]
    )
    expect(off.code).toBe(0)
    expect(off.calls[0]?.body).toEqual({ requireAgentTaskApproval: false })
  })

  it("rejects both approval flags at once", async () => {
    const result = await run(
      () => json(project()),
      [
        "projects",
        "update",
        "API",
        "--require-approval",
        "--no-require-approval",
      ]
    )
    expect(result.code).toBe(2)
    expect(result.stderr).toContain("not both")
    expect(result.calls).toHaveLength(0)
  })

  it("prints the raw project with --json", async () => {
    const result = await run(
      () => json(project({ name: "API v2" })),
      ["projects", "update", "API", "--name", "API v2", "--json"]
    )
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      key: "API",
      name: "API v2",
    })
  })
})

describe("projects archive and unarchive", () => {
  it("sends archived: true and explains how to restore", async () => {
    const result = await run(
      () => json(project({ archived: true })),
      ["projects", "archive", "API"]
    )
    expect(result.code).toBe(0)
    expect(result.calls[0]?.method).toBe("PATCH")
    expect(result.calls[0]?.path).toBe("/api/v1/projects/API")
    expect(result.calls[0]?.body).toEqual({ archived: true })
    expect(result.stdout).toContain("Archived API  API Gateway")
    expect(result.stdout).toContain("bord projects unarchive API")
  })

  it("sends archived: false to restore", async () => {
    const result = await run(
      () => json(project({ archived: false })),
      ["projects", "unarchive", "API"]
    )
    expect(result.code).toBe(0)
    expect(result.calls[0]?.body).toEqual({ archived: false })
    expect(result.stdout).toContain("Unarchived API  API Gateway")
  })

  it("accepts a project id and prints raw JSON", async () => {
    const result = await run(
      () => json(project({ archived: true })),
      ["projects", "archive", "0193a000-0000-7000-8000-000000000002", "--json"]
    )
    expect(result.code).toBe(0)
    expect(result.calls[0]?.path).toBe(
      "/api/v1/projects/0193a000-0000-7000-8000-000000000002"
    )
    expect(JSON.parse(result.stdout)).toMatchObject({ archived: true })
  })
})

describe("projects help", () => {
  it("marks the admin-only commands in their help", async () => {
    const result = await run(() => json({}), ["projects", "create", "--help"])
    expect(result.code).toBe(0)
    expect(result.stdout).toContain("Admin only")
    expect(result.stdout).toContain("forbidden (403)")
    expect(result.calls).toHaveLength(0)
  })
})
