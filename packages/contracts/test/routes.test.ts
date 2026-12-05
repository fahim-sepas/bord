import { describe, expect, it } from "vitest"
import {
  boardActorId,
  buildPath,
  IssueListQuery,
  parseBoardActorId,
  routes,
} from "../src/index.ts"

describe("route table", () => {
  const entries = Object.entries(routes)

  it("has one route per method + path", () => {
    const seen = new Set<string>()
    for (const [, r] of entries) {
      const key = `${r.method} ${r.path}`
      expect(seen.has(key), key).toBe(false)
      seen.add(key)
    }
  })

  it("declares exactly the params its path names", () => {
    for (const [name, r] of entries) {
      const inPath = [...r.path.matchAll(/:([A-Za-z]+)/g)].map((m) => m[1]).sort()
      const declared = "params" in r ? Object.keys(r.params.shape).sort() : []
      expect(declared, name).toEqual(inPath)
    }
  })

  it("never puts a body on GET or DELETE", () => {
    for (const [name, r] of entries) {
      if (r.method === "GET" || r.method === "DELETE") expect("body" in r, name).toBe(false)
    }
  })
})

describe("helpers", () => {
  it("builds paths", () => {
    expect(buildPath(routes.getIssue.path, { issue: "API-12" })).toBe("/api/v1/issues/API-12")
  })

  it("round-trips board actor ids", () => {
    expect(parseBoardActorId(boardActorId("u1", "Claude"))).toEqual({ userId: "u1", agentName: "claude" })
    expect(parseBoardActorId(boardActorId("u1"))).toEqual({ userId: "u1", agentName: null })
    expect(parseBoardActorId("board:client")).toBeNull()
  })

  it("parses query lists in both forms", () => {
    expect(IssueListQuery.parse({ state: "todo,done" }).state).toEqual(["todo", "done"])
    expect(IssueListQuery.parse({ state: ["todo", "done"] }).state).toEqual(["todo", "done"])
    expect(IssueListQuery.parse({ archived: "true" }).archived).toBe(true)
    expect(() => IssueListQuery.parse({ state: "nope" })).toThrow()
  })
})
