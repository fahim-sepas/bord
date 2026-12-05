"use client"

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import type {
  ActivityPage,
  ActivityWho,
  Issue,
  IssueListQuery,
  Page,
  RouteBody,
  UpdateIssue,
  User,
} from "@bord/contracts"
import * as React from "react"

import { api } from "@/lib/api"
import { filterToQuery, type IssueFilter } from "@/lib/filters"

export const keys = {
  authConfig: ["auth-config"] as const,
  me: ["me"] as const,
  users: ["users"] as const,
  projects: ["projects"] as const,
  project: (ref: string) => ["project", ref] as const,
  issuesAll: ["issues"] as const,
  issues: (query: IssueListQuery) => ["issues", query] as const,
  issue: (ref: string) => ["issue", ref] as const,
  timeline: (ref: string) => ["timeline", ref] as const,
  tasks: (ref: string) => ["tasks", ref] as const,
  relations: (ref: string) => ["relations", ref] as const,
  views: ["views"] as const,
  inbox: (unread?: boolean) => ["inbox", { unread: !!unread }] as const,
  inboxAll: ["inbox"] as const,
  agentKeys: (all?: boolean) => ["agentKeys", { all: !!all }] as const,
  agentKeysAll: ["agentKeys"] as const,
  webhooks: ["webhooks"] as const,
  activity: (filter: ActivityFilter) => ["activity", filter] as const,
}

/** Follows `nextCursor` so a small team's whole list fits one query. */
async function fetchAll<T>(
  load: (cursor: string | undefined) => Promise<Page<T>>,
  maxPages = 10
): Promise<T[]> {
  const items: T[] = []
  let cursor: string | undefined
  for (let i = 0; i < maxPages; i++) {
    const page = await load(cursor)
    items.push(...page.items)
    if (!page.nextCursor) break
    cursor = page.nextCursor
  }
  return items
}

// ── identity, people, projects ─────────────────────────────────────────────

export function useMe() {
  return useQuery({
    queryKey: keys.me,
    queryFn: ({ signal }) => api.me({ signal }),
    staleTime: 5 * 60_000,
  })
}

export function useUsers() {
  return useQuery({
    queryKey: keys.users,
    queryFn: async ({ signal }) => (await api.users.list({ signal })).items,
    staleTime: 5 * 60_000,
  })
}

/** Users by id, for rendering assignees from an id. */
export function useUserMap() {
  const { data } = useUsers()
  return React.useMemo(() => {
    const map = new Map<string, User>()
    for (const user of data ?? []) map.set(user.id, user)
    return map
  }, [data])
}

export function useProjects() {
  return useQuery({
    queryKey: keys.projects,
    queryFn: async ({ signal }) => (await api.projects.list({}, { signal })).items,
    staleTime: 60_000,
  })
}

export function useProject(ref: string) {
  return useQuery({
    queryKey: keys.project(ref),
    queryFn: ({ signal }) => api.projects.get(ref, { signal }),
  })
}

// ── issues ─────────────────────────────────────────────────────────────────

export function useIssues(filter: IssueFilter) {
  const query = filterToQuery(filter)
  return useQuery({
    queryKey: keys.issues(query),
    queryFn: ({ signal }) =>
      fetchAll((cursor) =>
        api.issues.list({ ...query, cursor, limit: 200 }, { signal })
      ),
    placeholderData: (previous) => previous,
  })
}

export function useIssue(ref: string) {
  return useQuery({
    queryKey: keys.issue(ref),
    queryFn: ({ signal }) => api.issues.get(ref, { signal }),
  })
}

export function useTimeline(ref: string) {
  return useQuery({
    queryKey: keys.timeline(ref),
    queryFn: ({ signal }) =>
      fetchAll((cursor) => api.timeline.get(ref, { cursor, limit: 200 }, { signal })),
  })
}

export function useTasks(ref: string) {
  return useQuery({
    queryKey: keys.tasks(ref),
    queryFn: ({ signal }) =>
      fetchAll((cursor) => api.tasks.list(ref, { cursor, limit: 200 }, { signal })),
  })
}

export function useRelations(ref: string) {
  return useQuery({
    queryKey: keys.relations(ref),
    queryFn: async ({ signal }) => (await api.relations.list(ref, { signal })).items,
  })
}

/** Writes a changed issue into every cached copy: the issue page and each list. */
export function writeIssueToCache(client: QueryClient, issue: Issue) {
  client.setQueryData(keys.issue(issue.key), issue)
  client.setQueryData(keys.issue(issue.id), issue)
  client.setQueriesData<Issue[]>({ queryKey: keys.issuesAll }, (list) =>
    list?.map((i) => (i.id === issue.id ? issue : i))
  )
}

function patchIssueInCache(client: QueryClient, issue: Issue, patch: UpdateIssue) {
  writeIssueToCache(client, { ...issue, ...patch } as Issue)
}

export function useUpdateIssue() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ issue, patch }: { issue: Issue; patch: UpdateIssue }) =>
      api.issues.update(issue.id, patch),
    onMutate: async ({ issue, patch }) => {
      await client.cancelQueries({ queryKey: keys.issuesAll })
      const snapshot = client.getQueriesData({ queryKey: keys.issuesAll })
      patchIssueInCache(client, issue, patch)
      return { snapshot, issue }
    },
    onError: (_error, _vars, context) => {
      if (!context) return
      for (const [key, data] of context.snapshot) client.setQueryData(key, data)
      writeIssueToCache(client, context.issue)
    },
    onSuccess: (issue) => writeIssueToCache(client, issue),
    onSettled: (_data, _error, { issue }) => {
      void client.invalidateQueries({ queryKey: keys.timeline(issue.key) })
    },
  })
}

export function useCreateIssue() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: RouteBody<"createIssue">) => api.issues.create(body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.issuesAll }),
  })
}

export function useArchiveIssue() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ issue, archived }: { issue: Issue; archived: boolean }) =>
      api.issues.archive(issue.id, { archived }),
    onSuccess: (issue) => {
      writeIssueToCache(client, issue)
      void client.invalidateQueries({ queryKey: keys.issuesAll })
    },
  })
}

// ── comments, relations ────────────────────────────────────────────────────

export function useCreateComment(issueRef: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: string) => api.comments.create(issueRef, { body }),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.timeline(issueRef) }),
  })
}

export function useAddRelation(issueRef: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: RouteBody<"addRelation">) => api.relations.add(issueRef, body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.relations(issueRef) }),
  })
}

export function useRemoveRelation(issueRef: string) {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (relationId: string) => api.relations.remove(issueRef, relationId),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.relations(issueRef) }),
  })
}

// ── saved views ────────────────────────────────────────────────────────────

export function useSavedViews() {
  return useQuery({
    queryKey: keys.views,
    queryFn: async ({ signal }) => (await api.views.list({ signal })).items,
    staleTime: 60_000,
  })
}

export function useCreateSavedView() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: RouteBody<"createSavedView">) => api.views.create(body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.views }),
  })
}

export function useDeleteSavedView() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.views.delete(id),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.views }),
  })
}

// ── inbox ──────────────────────────────────────────────────────────────────

export function useInbox(unread?: boolean) {
  return useQuery({
    queryKey: keys.inbox(unread),
    queryFn: async ({ signal }) =>
      fetchAll((cursor) => api.inbox.list({ unread, cursor, limit: 200 }, { signal }), 3),
  })
}

export function useMarkInboxRead() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: RouteBody<"markInboxRead">) => api.inbox.markRead(body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.inboxAll }),
  })
}

// ── tasks ──────────────────────────────────────────────────────────────────

/** Refreshes everything a task change can touch: tasks, timeline, the issue's derived state. */
export function useInvalidateIssue(issueRef: string) {
  const client = useQueryClient()
  return React.useCallback(() => {
    void client.invalidateQueries({ queryKey: keys.tasks(issueRef) })
    void client.invalidateQueries({ queryKey: keys.timeline(issueRef) })
    void client.invalidateQueries({ queryKey: keys.issue(issueRef) })
    void client.invalidateQueries({ queryKey: keys.issuesAll })
  }, [client, issueRef])
}

/** Every label seen on cached issues, for label pickers and filters. */
export function useKnownLabels() {
  const client = useQueryClient()
  const { data } = useIssues({})
  return React.useMemo(() => {
    const labels = new Set<string>()
    for (const issue of data ?? []) issue.labels.forEach((l) => labels.add(l))
    for (const [, list] of client.getQueriesData<Issue[]>({ queryKey: keys.issuesAll })) {
      list?.forEach((issue) => issue.labels.forEach((l) => labels.add(l)))
    }
    return Array.from(labels).sort()
  }, [client, data])
}

// ── activity ───────────────────────────────────────────────────────────────

export type ActivityFilter = { project: string | null; who: ActivityWho }

/** Entries kept on the page; older ones fall off as new ones arrive. */
const ACTIVITY_MAX = 500

export type ActivityLive = "connecting" | "live" | "offline"

/**
 * The activity feed: the latest entries, then whatever happens next. Board's
 * own SSE feed (`/api/board/events`, which also sees writes made on board
 * directly) is the wake-up; each wake reads what came after the last cursor
 * from `/api/v1/activity` and puts it on top.
 */
export function useActivity(filter: ActivityFilter, channel: string | null) {
  const client = useQueryClient()
  const key = keys.activity(filter)
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) =>
      api.activity.list(
        { project: filter.project ?? undefined, who: filter.who, limit: 100 },
        { signal }
      ),
    // Kept current by the stream below, not by refetching.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  })
  const [live, setLive] = React.useState<ActivityLive>("connecting")
  // Ids of entries that arrived live, after the first read (the page fades them in).
  const [arrived, setArrived] = React.useState<ReadonlySet<string>>(() => new Set())
  const loaded = query.data !== undefined

  React.useEffect(() => {
    if (!loaded || !channel) return
    const queryKey = keys.activity(filter)
    const cursorNow = () => client.getQueryData<ActivityPage>(queryKey)?.cursor
    if (!cursorNow()) return

    let disposed = false
    let running = false
    let again = false
    let timer: ReturnType<typeof setTimeout> | undefined

    async function catchUp() {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        do {
          again = false
          const after = cursorNow()
          if (!after) return
          const page = await api.activity.list({
            project: filter.project ?? undefined,
            who: filter.who,
            after,
          })
          if (disposed) return
          let added: string[] = []
          client.setQueryData<ActivityPage>(queryKey, (old) => {
            if (!old || old.cursor !== after) return old
            const seen = new Set(old.items.map((item) => item.id))
            const fresh = page.items.filter((item) => !seen.has(item.id))
            added = fresh.map((item) => item.id)
            return { cursor: page.cursor, items: [...fresh, ...old.items].slice(0, ACTIVITY_MAX) }
          })
          if (added.length) setArrived((previous) => new Set([...previous, ...added]))
        } while (again && !disposed)
      } catch {
        // The next event (or reconnect) tries again from the same cursor.
      } finally {
        running = false
      }
    }

    // Board's SSE frames: `event: board` for a matching event, bare `id:`
    // frames as the cursor moves past others. Only the former needs a read.
    // No `after`: the stream starts at the head (or Last-Event-ID on a
    // reconnect), and each open catches up from our own cursor, so nothing
    // between the first read and the stream is lost.
    let source: EventSource | null = null
    let retry: ReturnType<typeof setTimeout> | undefined
    const wake = () => {
      clearTimeout(timer)
      timer = setTimeout(() => void catchUp(), 150)
    }
    function connect() {
      if (disposed) return
      source = new EventSource(`/api/board/events?${new URLSearchParams({ channel: channel! })}`)
      source.onopen = () => {
        setLive("live")
        void catchUp()
      }
      source.addEventListener("board", wake)
      source.onerror = () => {
        if (!source || source.readyState !== EventSource.CLOSED) {
          setLive("connecting")
          return
        }
        // Refused outright (signed out, server down): EventSource gives up, so retry slowly.
        source.close()
        setLive("offline")
        retry = setTimeout(connect, 15_000)
      }
    }
    connect()

    return () => {
      disposed = true
      clearTimeout(timer)
      clearTimeout(retry)
      source?.close()
    }
    // `filter` is captured through its key; a new filter is a new feed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, loaded, channel, filter.project, filter.who])

  return { ...query, live, arrived }
}
