import { BordApiError } from "@bord/sdk"
import { describe, expect, it, vi } from "vitest"

import {
  IdempotencyKeys,
  fingerprintInput,
  isAmbiguousCreateError,
} from "./idempotency.ts"

function sequence() {
  let next = 0
  return vi.fn(() => `key-${++next}`)
}

describe("IdempotencyKeys", () => {
  it("makes one key per logical submission and reuses it for the same input", () => {
    const generate = sequence()
    const keys = new IdempotencyKeys(generate)
    const first = keys.key("createComment", "ISSUE-1", { body: "Looks good" })
    const retry = keys.key("createComment", "ISSUE-1", { body: "Looks good" })
    expect(retry).toBe(first)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it("rotates on changed input, other targets, and other operations", () => {
    const keys = new IdempotencyKeys(sequence())
    const first = keys.key("createComment", "ISSUE-1", { body: "v1" })
    const changed = keys.key("createComment", "ISSUE-1", { body: "v2" })
    expect(changed).not.toBe(first)
    expect(keys.key("createComment", "ISSUE-1", { body: "v2" })).toBe(changed)
    // Reverting after a changed submission is a new logical submission too.
    expect(keys.key("createComment", "ISSUE-1", { body: "v1" })).not.toBe(first)

    const beforeOtherTarget = keys.key("createTask", "ISSUE-1", { text: "next" })
    const otherTarget = keys.key("createTask", "ISSUE-2", { text: "next" })
    const otherOperation = keys.key("createComment", "ISSUE-1", { text: "next" })
    expect(otherTarget).not.toBe(beforeOtherTarget)
    expect(otherOperation).not.toBe(otherTarget)
  })

  it("resets on success, cancel, or new draft, and clear drops every scope", () => {
    const keys = new IdempotencyKeys(sequence())
    const first = keys.key("createIssue", "PROJ", { title: "One" })
    keys.reset("createIssue", "PROJ")
    const afterReset = keys.key("createIssue", "PROJ", { title: "One" })
    expect(afterReset).not.toBe(first)

    const comment = keys.key("createComment", "ISSUE-1", { body: "hi" })
    const task = keys.key("createTask", "ISSUE-1", { text: "do it" })
    keys.reset("createComment", "ISSUE-1")
    expect(keys.key("createComment", "ISSUE-1", { body: "hi" })).not.toBe(comment)
    // Resetting one operation/target leaves another scope pending.
    expect(keys.key("createTask", "ISSUE-1", { text: "do it" })).toBe(task)

    keys.clear()
    expect(keys.key("createTask", "ISSUE-1", { text: "do it" })).not.toBe(task)
  })

  it("keeps the key after ambiguous failures and rotates after definite failures", () => {
    const keys = new IdempotencyKeys(sequence())
    const first = keys.key("createComment", "ISSUE-1", { body: "hi" })

    keys.fail(new TypeError("Failed to fetch"), "createComment", "ISSUE-1")
    expect(keys.key("createComment", "ISSUE-1", { body: "hi" })).toBe(first)

    keys.fail(new BordApiError(503, "unavailable", "try later"), "createComment", "ISSUE-1")
    expect(keys.key("createComment", "ISSUE-1", { body: "hi" })).toBe(first)

    keys.fail(new BordApiError(409, "conflict", "archived"), "createComment", "ISSUE-1")
    expect(keys.key("createComment", "ISSUE-1", { body: "hi" })).not.toBe(first)
  })

  it("generates fresh random keys by default", () => {
    const keys = new IdempotencyKeys()
    const first = keys.key("createIssue", "PROJ", { title: "Random" })
    keys.reset("createIssue", "PROJ")
    const second = keys.key("createIssue", "PROJ", { title: "Random" })
    expect(first).not.toBe("")
    expect(first).not.toBe(second)
  })
})

describe("idempotency helpers", () => {
  it("classifies network, timeout, and server failures as ambiguous", () => {
    expect(isAmbiguousCreateError(new TypeError("Lost response"))).toBe(true)
    expect(isAmbiguousCreateError(new BordApiError(408, "timeout", "timeout"))).toBe(true)
    expect(isAmbiguousCreateError(new BordApiError(500, "internal", "oops"))).toBe(true)
    expect(isAmbiguousCreateError(new BordApiError(502, "bad_gateway", "oops"))).toBe(true)
    expect(isAmbiguousCreateError(new BordApiError(400, "bad_request", "no"))).toBe(false)
    expect(isAmbiguousCreateError(new BordApiError(403, "forbidden", "no"))).toBe(false)
    expect(isAmbiguousCreateError(new BordApiError(409, "conflict", "no"))).toBe(false)
  })

  it("fingerprints objects independently of key order while preserving changes", () => {
    expect(fingerprintInput({ body: "x", labels: ["a", "b"] })).toBe(
      fingerprintInput({ labels: ["a", "b"], body: "x" })
    )
    expect(fingerprintInput({ body: "x" })).not.toBe(fingerprintInput({ body: "y" }))
  })
})
