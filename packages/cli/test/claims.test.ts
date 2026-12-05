import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  claimIdentity,
  createClaimStore,
  defaultClaimsFile,
} from "../src/claims.ts"

const NOW = Date.parse("2026-12-05T14:00:00.000Z")
const SOON = "2026-12-05T14:05:00.000Z"
const PAST = "2026-12-05T13:00:00.000Z"

let directory: string
let file: string

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bord-claims-"))
  file = join(directory, "claims.json")
})

afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
})

function store(identity = "user:ronin") {
  return createClaimStore({
    file,
    url: "http://api.test",
    identity,
    now: () => NOW,
  })
}

describe("claim store", () => {
  it("saves, reads and deletes a claim", () => {
    const claims = store()
    claims.set("1843", { token: "secret", epoch: 2, until: SOON })

    expect(claims.get("1843")).toMatchObject({
      token: "secret",
      epoch: 2,
      until: SOON,
    })
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      version: 1,
    })

    claims.delete("1843")
    expect(claims.get("1843")).toBeUndefined()
  })

  it("ignores claims whose lease has expired", () => {
    const claims = store()
    claims.set("1843", { token: "secret", epoch: 2, until: PAST })
    expect(claims.get("1843")).toBeUndefined()
    expect(claims.list()).toEqual([])
  })

  it("scopes claims by API and actor", () => {
    store("user:ronin").set("1843", {
      token: "secret",
      epoch: 2,
      until: SOON,
    })

    expect(store("user:alice").get("1843")).toBeUndefined()
    expect(store("user:ronin").list()).toHaveLength(1)
  })

  it("recovers from a corrupt file", () => {
    store().set("1", { token: "t", epoch: 0, until: SOON })
    writeFileSync(file, "not json")
    const claims = store()
    expect(claims.list()).toEqual([])
    claims.set("2", { token: "t2", epoch: 1, until: SOON })
    expect(claims.get("2")).toMatchObject({ token: "t2" })
  })
})

describe("claim identity", () => {
  it("never stores the agent key itself", () => {
    const identity = claimIdentity({
      url: "http://api.test",
      agentKey: "bord_ak_supersecret",
      json: false,
    })
    expect(identity).toMatch(/^agent:[0-9a-f]{12}$/)
    expect(identity).not.toContain("supersecret")
  })

  it("defaults to a state file under XDG_STATE_HOME", () => {
    expect(defaultClaimsFile({ XDG_STATE_HOME: "/tmp/state" })).toBe(
      "/tmp/state/bord/claims.json"
    )
    expect(defaultClaimsFile({ BORD_CLAIMS_FILE: "/tmp/explicit.json" })).toBe(
      "/tmp/explicit.json"
    )
  })
})
