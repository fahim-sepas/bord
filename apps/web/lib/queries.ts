"use client"

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import type {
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
