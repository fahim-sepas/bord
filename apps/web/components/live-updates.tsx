"use client"

import { BordEventType, routes, type BordEvent } from "@bord/contracts"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import * as React from "react"

import { keys } from "@/lib/queries"

export type LiveStatus = "connecting" | "live" | "unavailable" | "offline"

const LiveStatusContext = React.createContext<LiveStatus>("connecting")

export function useLiveStatus() {
  return React.useContext(LiveStatusContext)
}

function apply(client: QueryClient, event: BordEvent) {
  const invalidate = (queryKey: readonly unknown[]) =>
    void client.invalidateQueries({ queryKey })
  switch (event.type) {
    case "issue.created":
    case "issue.updated":
    case "issue.archived":
    case "issue.deleted":
      invalidate(keys.issuesAll)
      invalidate(["issue"])
      invalidate(["timeline"])
      // The approvals list shows issue titles and drops archived issues.
      if (event.type !== "issue.created") invalidate(keys.approvals)
      break
    case "relation.changed":
      invalidate(["relations"])
      break
    case "comment.created":
      invalidate(["timeline"])
      break
    case "task.changed":
      invalidate(["tasks"])
      invalidate(["timeline"])
      invalidate(["issue"])
      invalidate(keys.issuesAll)
      invalidate(keys.approvals)
      break
    case "inbox.changed":
      invalidate(keys.inboxAll)
      break
    case "project.changed":
      invalidate(keys.projects)
      invalidate(["project"])
      // Archiving a project drops its held tasks from the approvals list.
      invalidate(keys.approvals)
      break
  }
}

/**
 * One SSE connection for the whole app. Events only say what changed, so each
 * one invalidates the queries that show it. EventSource resumes with
 * Last-Event-ID by itself; when the server refuses outright (a 501 before the
 * route ships, or a 401) it closes for good, so we retry slowly.
 */
export function LiveUpdates({ children }: { children: React.ReactNode }) {
  const client = useQueryClient()
  const [status, setStatus] = React.useState<LiveStatus>("connecting")

  React.useEffect(() => {
    let source: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | undefined
    let disposed = false

    const onEvent = (message: MessageEvent<string>) => {
      try {
        apply(client, JSON.parse(message.data) as BordEvent)
      } catch {
        // A malformed event: the next refetch catches up anyway.
      }
    }

    function connect() {
      if (disposed) return
      source = new EventSource(routes.events.path)
      source.onopen = () => {
        setStatus((previous) => {
          // Back after a gap: anything may have changed meanwhile.
          if (previous !== "live" && previous !== "connecting") void client.invalidateQueries()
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
      source?.close()
    }
  }, [client])

  return <LiveStatusContext.Provider value={status}>{children}</LiveStatusContext.Provider>
}
