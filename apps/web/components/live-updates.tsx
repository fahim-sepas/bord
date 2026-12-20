"use client"

import { BordEventType, routes, type BordEvent, type Issue } from "@bord/contracts"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import * as React from "react"

import { byId, selectFlattened, type CursorPages } from "@/lib/paging"
import { keys } from "@/lib/queries"

export type LiveStatus = "connecting" | "live" | "unavailable" | "offline"

const LiveStatusContext = React.createContext<LiveStatus>("connecting")

export function useLiveStatus() {
  return React.useContext(LiveStatusContext)
}

function issueKeysFor(client: QueryClient, issueId: string): string[] {
  const refs = [issueId]
  const cached = client.getQueryData<Issue>(keys.issue(issueId))
  if (cached?.key) {
    refs.push(cached.key)
    return refs
  }
  // Pages opened by key cache the issue under ["issue", key]; find ours by id.
  for (const [, issue] of client.getQueriesData<Issue>({ queryKey: ["issue"] })) {
    if (issue?.id === issueId && issue.key) {
      refs.push(issue.key)
      return refs
    }
  }
  for (const [, data] of client.getQueriesData<CursorPages<Issue>>({
    queryKey: keys.issuesAll,
  })) {
    if (!data) continue
    const found = selectFlattened(data, byId).find((i) => i.id === issueId)
    if (found) {
      refs.push(found.key)
      return refs
    }
  }
  return refs
}

type PendingFlush = {
  prefixes: Set<string>
  issueIds: Set<string>
  issueTasks: Set<string>
  issueTimelines: Set<string>
  issueRelations: Set<string>
}

function createPending(): PendingFlush {
  return {
    prefixes: new Set(),
    issueIds: new Set(),
    issueTasks: new Set(),
    issueTimelines: new Set(),
    issueRelations: new Set(),
  }
}

function record(pending: PendingFlush, event: BordEvent) {
  switch (event.type) {
    case "issue.created":
    case "issue.updated":
    case "issue.archived":
    case "issue.deleted":
      pending.prefixes.add("issues")
      pending.prefixes.add("pulse")
      if (event.issueId) {
        pending.issueIds.add(event.issueId)
        pending.issueTimelines.add(event.issueId)
      } else {
        pending.prefixes.add("issue")
        pending.prefixes.add("timeline")
      }
      if (event.type !== "issue.created") pending.prefixes.add("approvals")
      break
    case "relation.changed":
      if (event.issueId) pending.issueRelations.add(event.issueId)
      else pending.prefixes.add("relations")
      break
    case "comment.created":
      if (event.issueId) pending.issueTimelines.add(event.issueId)
      else pending.prefixes.add("timeline")
      break
    case "task.changed":
      pending.prefixes.add("issues")
      pending.prefixes.add("approvals")
      pending.prefixes.add("pulse")
      if (event.issueId) {
        pending.issueIds.add(event.issueId)
        pending.issueTasks.add(event.issueId)
        pending.issueTimelines.add(event.issueId)
      } else {
        pending.prefixes.add("tasks")
        pending.prefixes.add("timeline")
        pending.prefixes.add("issue")
      }
      break
    case "inbox.changed":
      pending.prefixes.add("inbox")
      break
    case "project.changed":
      pending.prefixes.add("projects")
      pending.prefixes.add("project")
      pending.prefixes.add("approvals")
      pending.prefixes.add("pulse")
      break
    case "agent_key.changed":
      pending.prefixes.add("agentKeys")
      break
    case "webhook.changed":
      pending.prefixes.add("webhooks")
      break
  }
}

/** Pulse is a whole-board read: refresh it at most this often however busy the fleet is. */
const PULSE_MIN_INTERVAL_MS = 5_000

function flushPending(client: QueryClient, pending: PendingFlush) {
  for (const prefix of pending.prefixes) {
    if (prefix === "pulse") continue // throttled separately
    void client.invalidateQueries({ queryKey: [prefix] })
  }
  if (!pending.prefixes.has("issue")) {
    for (const id of pending.issueIds) {
      for (const ref of issueKeysFor(client, id)) {
        void client.invalidateQueries({ queryKey: keys.issue(ref) })
      }
    }
  }
  if (!pending.prefixes.has("tasks")) {
    for (const id of pending.issueTasks) {
      for (const ref of issueKeysFor(client, id)) {
        void client.invalidateQueries({ queryKey: keys.tasks(ref) })
      }
    }
  }
  if (!pending.prefixes.has("timeline")) {
    for (const id of pending.issueTimelines) {
      for (const ref of issueKeysFor(client, id)) {
        void client.invalidateQueries({ queryKey: keys.timeline(ref) })
      }
    }
  }
  if (!pending.prefixes.has("relations")) {
    for (const id of pending.issueRelations) {
      for (const ref of issueKeysFor(client, id)) {
        void client.invalidateQueries({ queryKey: keys.relations(ref) })
      }
    }
  }
}

export function LiveUpdates({ children }: { children: React.ReactNode }) {
  const client = useQueryClient()
  const [status, setStatus] = React.useState<LiveStatus>("connecting")

  React.useEffect(() => {
    let source: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | undefined
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    let pulseTimer: ReturnType<typeof setTimeout> | undefined
    let lastPulse = 0
    let pending = createPending()
    let disposed = false

    const schedulePulse = () => {
      if (pulseTimer) return
      const wait = Math.max(0, lastPulse + PULSE_MIN_INTERVAL_MS - Date.now())
      pulseTimer = setTimeout(() => {
        pulseTimer = undefined
        lastPulse = Date.now()
        void client.invalidateQueries({ queryKey: keys.pulseAll })
      }, wait)
    }

    const scheduleFlush = () => {
      flushTimer ??= setTimeout(() => {
        flushTimer = undefined
        const batch = pending
        pending = createPending()
        if (batch.prefixes.has("pulse")) schedulePulse()
        flushPending(client, batch)
      }, 150)
    }

    const onEvent = (message: MessageEvent<string>) => {
      try {
        const event = JSON.parse(message.data) as BordEvent
        record(pending, event)
        if (event.issueId) window.dispatchEvent(new Event("bord:activity"))
        scheduleFlush()
      } catch {
        // Malformed frames are ignored; reconnect catches up.
      }
    }

    function connect() {
      if (disposed) return
      source = new EventSource(routes.events.path)
      source.onopen = () => {
        window.dispatchEvent(new Event("bord:activity"))
        setStatus((previous) => {
          if (previous !== "live" && previous !== "connecting") void client.invalidateQueries({ predicate: (query) => query.queryKey[0] !== "activity" })
          return "live"
        })
      }
      source.onmessage = onEvent
      for (const type of BordEventType.options) source.addEventListener(type, onEvent)
      source.onerror = () => {
        if (!source) return
        if (source.readyState === EventSource.CLOSED) {
          source.close()
          setStatus("unavailable")
          retry = setTimeout(connect, 30_000)
        } else {
          setStatus("offline")
        }
      }
    }

    connect()
    return () => {
      disposed = true
      clearTimeout(retry)
      clearTimeout(flushTimer)
      clearTimeout(pulseTimer)
      source?.close()
    }
  }, [client])

  return <LiveStatusContext.Provider value={status}>{children}</LiveStatusContext.Provider>
}
