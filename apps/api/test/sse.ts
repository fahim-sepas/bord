import { BordEvent } from "@bord/contracts"

const TIMEOUT = Symbol("timeout")

function timeoutAfter<T>(
  promise: Promise<T>,
  ms: number
): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<typeof TIMEOUT>(
      (resolve) => (timer = setTimeout(() => resolve(TIMEOUT), Math.max(1, ms)))
    ),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

type Frame = { data?: BordEvent; comments: string[] }
type Read = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>
type Result =
  { kind: "event"; event: BordEvent } | { kind: "ended" } | { kind: "timeout" }
class Timeout extends Error {}

export function openSse(res: Response) {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  const frames: Frame[] = []
  let buffer = ""
  let ended = false
  let pending: Promise<Read> | null = null

  const parse = (chunk: Uint8Array) => {
    buffer += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const frame: Frame = { comments: [] }
      for (const line of buffer.slice(0, end).split("\n")) {
        if (line.startsWith(":")) frame.comments.push(line.slice(1).trim())
        else if (line.startsWith("data: "))
          frame.data = BordEvent.parse(JSON.parse(line.slice(6)))
      }
      frames.push(frame)
      buffer = buffer.slice(end + 2)
    }
  }

  async function readFrame(deadline: number): Promise<Frame | null> {
    for (;;) {
      if (frames.length) return frames.shift()!
      if (ended) return null
      const left = deadline - Date.now()
      if (left <= 0) throw new Timeout("SSE frame timed out")
      pending ??= reader.read()
      const read = pending
      let out: Read | typeof TIMEOUT
      try {
        out = await timeoutAfter(read, left)
      } catch (error) {
        pending = null
        ended = true
        throw error
      }
      if (out === TIMEOUT) throw new Timeout("SSE frame timed out")
      pending = null
      if (out.done) {
        ended = true
        return null
      }
      parse(out.value)
    }
  }

  async function result(ms: number): Promise<Result> {
    const deadline = Date.now() + ms
    try {
      for (;;) {
        const frame = await readFrame(deadline)
        if (!frame) return { kind: "ended" }
        if (frame.data) return { kind: "event", event: frame.data }
      }
    } catch (error) {
      if (error instanceof Timeout) return { kind: "timeout" }
      throw error
    }
  }

  async function next(ms = 3_000) {
    const r = await result(ms)
    if (r.kind === "timeout") throw new Error(`no event within ${ms}ms`)
    return r.kind === "ended" ? null : r.event
  }

  async function events(count: number, ms = 3_000) {
    const deadline = Date.now() + ms
    const out: BordEvent[] = []
    while (out.length < count) {
      const r = await result(Math.max(0, deadline - Date.now()))
      if (r.kind === "timeout")
        throw new Error(`got ${out.length}/${count} events in ${ms}ms`)
      if (r.kind === "ended") break
      out.push(r.event)
    }
    return out
  }

  async function comment(name: string, ms = 2_000) {
    const deadline = Date.now() + ms
    for (;;) {
      const frame = await readFrame(deadline).catch((error) => {
        throw error instanceof Timeout
          ? new Error(`no : ${name} within ${ms}ms`)
          : error
      })
      if (!frame) throw new Error(`stream ended before : ${name}`)
      if (frame.comments.includes(name)) return
    }
  }

  async function closed(ms = 2_000) {
    const deadline = Date.now() + ms
    for (;;) {
      const r = await result(Math.max(1, deadline - Date.now()))
      if (r.kind === "timeout") throw new Error(`stream open after ${ms}ms`)
      if (r.kind === "ended") return
    }
  }

  async function cancel() {
    ended = true
    await reader.cancel().catch(() => {})
  }

  return { next, result, events, comment, closed, cancel }
}
