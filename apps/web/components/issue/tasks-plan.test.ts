import { describe, expect, it } from "vitest"

import {
  runBatchPlan,
  type CreateTaskBody,
  type TaskCreator,
} from "./tasks-plan"

type Call = { key: string; body: CreateTaskBody }

function keyFactory(prefix = "key") {
  let count = 0
  return () => `${prefix}-${++count}`
}

function recorder(onCreate: (call: Call, attempt: number) => string | Error) {
  const calls: Call[] = []
  const create: TaskCreator = async (_issueKey, body, { idempotencyKey }) => {
    const call: Call = {
      key: idempotencyKey,
      body: { ...body, needs: [...body.needs] },
    }
    calls.push(call)
    const result = onCreate(call, calls.length)
    if (result instanceof Error) throw result
    return { task: { id: result } }
  }
  return { calls, create }
}

describe("runBatchPlan", () => {
  it("retries step 2 of 3 with the confirmed predecessor and original dependencies", async () => {
    const createKey = keyFactory()
    let nextId = 0
    let fail = true
    const { calls, create } = recorder((call) => {
      if (call.body.text === "Step 2" && fail) {
        fail = false
        return new Error("step 2 failed")
      }
      return `t-${++nextId}`
    })

    const first = await runBatchPlan({
      issueKey: "API-1",
      rawText: "- Step 1\n- Step 2\n- Step 3",
      existing: null,
      chainSequentially: true,
      create,
      createKey,
    })
    if (first.status !== "error") throw new Error("expected failure")

    expect(first.remainingText).toBe("- Step 2\n- Step 3")
    expect(first.plan).toEqual({
      issueKey: "API-1",
      predecessorId: "t-1",
      pending: {
        idempotencyKey: "key-2",
        body: { text: "Step 2", needs: ["t-1"], claim: false },
      },
    })

    const retry = await runBatchPlan({
      issueKey: "API-1",
      rawText: first.remainingText!,
      existing: first.plan,
      chainSequentially: true,
      create,
      createKey,
    })
    if (retry.status !== "success") throw new Error("expected success")

    expect(retry).toEqual({ status: "success", created: 2, plan: null })
    expect(calls.slice(2)).toEqual([
      {
        key: "key-2",
        body: { text: "Step 2", needs: ["t-1"], claim: false },
      },
      {
        key: "key-3",
        body: { text: "Step 3", needs: ["t-2"], claim: false },
      },
    ])
  })

  it("replays the same key and body when step 2's response is lost", async () => {
    const createKey = keyFactory()
    const stored = new Map<string, { id: string; body: CreateTaskBody }>()
    const calls: Call[] = []
    let loseResponse = true
    const create: TaskCreator = async (_issueKey, body, { idempotencyKey }) => {
      calls.push({
        key: idempotencyKey,
        body: { ...body, needs: [...body.needs] },
      })
      const existing = stored.get(idempotencyKey)
      if (existing) return { task: { id: existing.id } }
      const id = `t-${stored.size + 1}`
      stored.set(idempotencyKey, {
        id,
        body: { ...body, needs: [...body.needs] },
      })
      if (body.text === "Step 2" && loseResponse) {
        loseResponse = false
        throw new Error("connection reset after commit")
      }
      return { task: { id } }
    }

    const first = await runBatchPlan({
      issueKey: "API-1",
      rawText: "Step 1\nStep 2\nStep 3",
      existing: null,
      chainSequentially: true,
      create,
      createKey,
    })
    if (first.status !== "error") throw new Error("expected failure")
    expect(stored.size).toBe(2)

    const retry = await runBatchPlan({
      issueKey: "API-1",
      rawText: first.remainingText!,
      existing: first.plan,
      chainSequentially: true,
      create,
      createKey,
    })
    if (retry.status !== "success") throw new Error("expected success")

    expect(stored.size).toBe(3)
    expect([...stored.values()].map((entry) => entry.id)).toEqual([
      "t-1",
      "t-2",
      "t-3",
    ])
    expect(calls.at(-1)).toEqual({
      key: "key-3",
      body: { text: "Step 3", needs: ["t-2"], claim: false },
    })
    expect(calls[2]).toEqual({
      key: "key-2",
      body: { text: "Step 2", needs: ["t-1"], claim: false },
    })
  })

  it("keeps identical parallel duplicate lines independent across a partial retry", async () => {
    const createKey = keyFactory()
    let nextId = 0
    let fail = true
    const { calls, create } = recorder((call, attempt) => {
      if (call.body.text !== "Repeat") throw new Error("unexpected line")
      if (attempt === 2 && fail) {
        fail = false
        return new Error("second repeat failed")
      }
      return `t-${++nextId}`
    })

    const first = await runBatchPlan({
      issueKey: "API-1",
      rawText: "Repeat\nRepeat\nRepeat",
      existing: null,
      chainSequentially: false,
      create,
      createKey,
    })
    if (first.status !== "error") throw new Error("expected failure")
    expect(first.remainingText).toBe("Repeat\nRepeat")
    expect(first.plan.pending).toEqual({
      idempotencyKey: "key-2",
      body: { text: "Repeat", needs: [], claim: false },
    })

    const retry = await runBatchPlan({
      issueKey: "API-1",
      rawText: first.remainingText!,
      existing: first.plan,
      chainSequentially: false,
      create,
      createKey,
    })
    if (retry.status !== "success") throw new Error("expected success")

    expect(calls.map((call) => call.key)).toEqual([
      "key-1",
      "key-2",
      "key-2",
      "key-3",
    ])
    expect(calls.map((call) => call.body.needs)).toEqual([[], [], [], []])
    expect(nextId).toBe(3)
  })

  it("pins the failed body across a chain toggle, then uses the new mode", async () => {
    const createKey = keyFactory()
    let nextId = 0
    let fail = true
    const { calls, create } = recorder((call) => {
      if (call.body.text === "Step 2" && fail) {
        fail = false
        return new Error("step 2 failed")
      }
      return `t-${++nextId}`
    })

    const first = await runBatchPlan({
      issueKey: "API-1",
      rawText: "Step 1\nStep 2\nStep 3",
      existing: null,
      chainSequentially: true,
      create,
      createKey,
    })
    if (first.status !== "error") throw new Error("expected failure")

    const retry = await runBatchPlan({
      issueKey: "API-1",
      rawText: first.remainingText!,
      existing: first.plan,
      chainSequentially: false,
      create,
      createKey,
    })
    if (retry.status !== "success") throw new Error("expected success")

    // The ambiguous failed step replays its old body; later steps follow the toggle.
    expect(calls.slice(2)).toEqual([
      {
        key: "key-2",
        body: { text: "Step 2", needs: ["t-1"], claim: false },
      },
      { key: "key-3", body: { text: "Step 3", needs: [], claim: false } },
    ])
  })

  it("rotates keys when the pending step is edited but keeps the predecessor", async () => {
    const createKey = keyFactory()
    let nextId = 0
    let fail = true
    const { calls, create } = recorder((call) => {
      if (call.body.text === "Step 2" && fail) {
        fail = false
        return new Error("step 2 failed")
      }
      return `t-${++nextId}`
    })

    const first = await runBatchPlan({
      issueKey: "API-1",
      rawText: "Step 1\nStep 2\nStep 3",
      existing: null,
      chainSequentially: true,
      create,
      createKey,
    })
    if (first.status !== "error") throw new Error("expected failure")

    const retry = await runBatchPlan({
      issueKey: "API-1",
      rawText: "Step 2 revised\nStep 3",
      existing: first.plan,
      chainSequentially: true,
      create,
      createKey,
    })
    if (retry.status !== "success") throw new Error("expected success")

    expect(calls.slice(2)).toEqual([
      {
        key: "key-3",
        body: { text: "Step 2 revised", needs: ["t-1"], claim: false },
      },
      {
        key: "key-4",
        body: { text: "Step 3", needs: ["t-2"], claim: false },
      },
    ])
  })

  it("resets predecessor and pending request for a new issue or fresh plan", async () => {
    const createKey = keyFactory()
    const first = await runBatchPlan({
      issueKey: "API-1",
      rawText: "Step 1\nStep 2\nStep 3",
      existing: null,
      chainSequentially: true,
      create: recorder((call) =>
        call.body.text === "Step 2" ? new Error("failed") : "t-1"
      ).create,
      createKey,
    })
    if (first.status !== "error") throw new Error("expected failure")

    const newIssue = recorder(() => "t-new")
    const newIssueResult = await runBatchPlan({
      issueKey: "OTHER-2",
      rawText: "Step 2\nStep 3",
      existing: first.plan,
      chainSequentially: true,
      create: newIssue.create,
      createKey: keyFactory(),
    })
    expect(newIssueResult.status).toBe("success")
    expect(newIssue.calls).toEqual([
      {
        key: "key-1",
        body: { text: "Step 2", needs: [], claim: false },
      },
      {
        key: "key-2",
        body: { text: "Step 3", needs: ["t-new"], claim: false },
      },
    ])

    const fresh = recorder(() => "t-fresh")
    await runBatchPlan({
      issueKey: "API-1",
      rawText: "Fresh",
      existing: null,
      chainSequentially: true,
      create: fresh.create,
      createKey: keyFactory("fresh"),
    })
    expect(fresh.calls).toEqual([
      {
        key: "fresh-1",
        body: { text: "Fresh", needs: [], claim: false },
      },
    ])

    const empty = await runBatchPlan({
      issueKey: "API-1",
      rawText: "  \n\n",
      existing: first.plan,
      chainSequentially: true,
      create: fresh.create,
      createKey: keyFactory(),
    })
    expect(empty).toEqual({ status: "success", created: 0, plan: null })
  })
})
