"use client"

import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query"
import type {
  ActivityPage,
  ActivityWho,
  InboxItem,
  Issue,
  IssueListQuery,
  IssueState,
  PendingApproval,
  Project,
  RouteBody,
  Task,
  TimelineEntry,
  UpdateIssue,
  User,
} from "@bord/contracts"
import * as React from "react"

import { api, isApiError } from "@/lib/api"
import { filterToQuery, type IssueFilter } from "@/lib/filters"
import { IdempotencyKeys } from "@/lib/idempotency"
import {
  compareRank,
  moveIssueBody,
  provisionalRank,
} from "@/lib/kanban-move"
import {
  approvalKey,
  byId,
  nextCursorParam,
  selectChronological,
  selectFlattened,
  timelineKey,
  writePagedItem,
  type CursorPages,
  type CursorParam,
} from "@/lib/paging"

export { compareRank, provisionalRank }

export const keys = {
  authConfig: ["auth-config"] as const,
  me: ["me"] as const,
  users: ["users"] as const,
  projects: ["projects"] as const,
  /** Under `projects`, so invalidating that prefix refreshes both lists. */
  archivedProjects: ["projects", "archived"] as const,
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
  approvals: ["approvals"] as const,
  pulseAll: ["pulse"] as const,
  pulse: (project?: string) => ["pulse", project ?? "all"] as const,
  pulseSummary: (project?: string) => ["pulse", "summary", project ?? "all"] as const,
}

const PAGE_LIMIT = 200
const FIRST_CURSOR: CursorParam = undefined

const selectIssues = (data: CursorPages<Issue>) => selectFlattened(data, byId)
const selectTasks = (data: CursorPages<Task>) => selectFlattened(data, byId)
const selectTimeline = (data: CursorPages<TimelineEntry>) =>
  selectChronological(data, timelineKey)
const selectInbox = (data: CursorPages<InboxItem>) => selectFlattened(data, byId)
const selectApprovals = (data: CursorPages<PendingApproval>) =>
  selectFlattened(data, approvalKey)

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

export function useArchivedProjects(enabled = true) {
  return useQuery({
    queryKey: keys.archivedProjects,
    queryFn: async ({ signal }) =>
      (await api.projects.list({ archived: true }, { signal })).items,
    enabled,
  })
}

/** Admin. */
export function useCreateProject() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: RouteBody<"createProject">) => api.projects.create(body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.projects }),
  })
}

/** Admin: rename, describe, approval gate, archive/unarchive. */
export function useUpdateProject() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ project, patch }: { project: string; patch: RouteBody<"updateProject"> }) =>
      api.projects.update(project, patch),
    onSuccess: (project) => {
      client.setQueryData(keys.project(project.key), project)
      client.setQueryData(keys.project(project.id), project)
      // Write it into both lists at once so switches don't flick back until the refetch.
      for (const key of [keys.projects, keys.archivedProjects]) {
        client.setQueryData<Project[]>(key, (list) =>
          list?.map((p) => (p.id === project.id ? project : p))
        )
      }
      void client.invalidateQueries({ queryKey: keys.issuesAll })
      return client.invalidateQueries({ queryKey: keys.projects })
    },
  })
}

/** Admin. Answers the person's one-time password once. */
export function useCreateUser() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: (body: RouteBody<"createUser">) => api.users.create(body),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.users }),
  })
}

/** Admin: name, email, role, deactivate/reactivate. */
export function useUpdateUser() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ user, patch }: { user: string; patch: RouteBody<"updateUser"> }) =>
      api.users.update(user, patch),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: keys.users })
      void client.invalidateQueries({ queryKey: keys.me })
    },
  })
}

/** Admin. Answers the new one-time password once. */
export function useResetUserPassword() {
  return useMutation({
    mutationFn: (user: string) => api.users.resetPassword(user),
  })
}

// ── issues ─────────────────────────────────────────────────────────────────

export function useIssues(filter: IssueFilter, sort?: IssueListQuery["sort"]) {
  const query: IssueListQuery = {
    ...filterToQuery(filter),
    ...(sort ? { sort } : {}),
  }
  return useInfiniteQuery({
    queryKey: keys.issues(query),
    queryFn: ({ signal, pageParam }) =>
      api.issues.list({ ...query, cursor: pageParam, limit: PAGE_LIMIT }, { signal }),
    initialPageParam: FIRST_CURSOR,
    getNextPageParam: nextCursorParam,
    select: selectIssues,
    placeholderData: (previous, previousQuery) => {
      const previousParams = previousQuery?.queryKey[1] as IssueListQuery | undefined
      return previousParams?.sort === sort && previousParams?.q === query.q
        ? previous
        : undefined
    },
  })
}

export function useIssue(ref: string) {
  return useQuery({
    queryKey: keys.issue(ref),
    queryFn: ({ signal }) => api.issues.get(ref, { signal }),
  })
}

function timelinePage(ref: string, cursor: CursorParam, signal: AbortSignal) {
  return api.timeline.get(ref, { cursor, limit: PAGE_LIMIT, order: "desc" }, { signal })
}

export function useTimeline(ref: string) {
  return useInfiniteQuery({
    queryKey: keys.timeline(ref),
    queryFn: ({ signal, pageParam }) => timelinePage(ref, pageParam, signal),
    initialPageParam: FIRST_CURSOR,
    getNextPageParam: nextCursorParam,
    select: selectTimeline,
  })
}

export function useTasks(ref: string) {
  return useInfiniteQuery({
    queryKey: keys.tasks(ref),
    queryFn: ({ signal, pageParam }) =>
      api.tasks.list(ref, { cursor: pageParam, limit: PAGE_LIMIT }, { signal }),
    initialPageParam: FIRST_CURSOR,
    getNextPageParam: nextCursorParam,
    select: selectTasks,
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
  writePagedItem<Issue>(client, keys.issuesAll, (i) => i.id === issue.id, issue)
}

function patchIssueInCache(client: QueryClient, issue: Issue, patch: UpdateIssue) {
  writeIssueToCache(client, { ...issue, ...patch } as Issue)
}

/** Restore only the failed mutation's issue(s), keeping concurrent pages and edits to other issues. */
function rollbackIssues(client: QueryClient, issues: Issue[]) {
  for (const issue of issues) {
    writeIssueToCache(client, issue)
    void client.invalidateQueries({ queryKey: keys.issue(issue.key) })
    void client.invalidateQueries({ queryKey: keys.issue(issue.id) })
  }
  void client.invalidateQueries({ queryKey: keys.issuesAll })
}

export function useUpdateIssue() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ issue, patch }: { issue: Issue; patch: UpdateIssue }) =>
      api.issues.update(issue.id, patch),
    onMutate: async ({ issue, patch }) => {
      await client.cancelQueries({ queryKey: keys.issuesAll })
      patchIssueInCache(client, issue, patch)
      return { issue }
    },
    onError: (_error, _vars, context) => {
      if (!context) return
      rollbackIssues(client, [context.issue])
    },
    onSuccess: (issue) => writeIssueToCache(client, issue),
    onSettled: (_data, _error, { issue }) => {
      void client.invalidateQueries({ queryKey: keys.timeline(issue.key) })
    },
  })
}

/**
 * Places an issue on the board: right after `after`, else before `before`, in
 * `state`'s column. The card lands at once with a provisional rank; the
 * server's answer replaces it. In a column without same-project neighbours a
 * move between states is a state-only change and keeps the issue's rank.
 */
export function useMoveIssue() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async ({ issue, state, after, before }: MoveVars) => {
      const body = moveIssueBody(issue, state, after, before)
      if (!body) return issue
      return api.issues.move(issue.id, body)
    },
    onMutate: async ({ issue, state, after, before, known }) => {
      await client.cancelQueries({ queryKey: keys.issuesAll })
      const rank = provisionalRank(issue, known, after, before) ?? issue.rank
      writeIssueToCache(client, { ...issue, rank, ...(state ? { state } : {}) })
      return { issue }
    },
    onError: (_error, _vars, context) => {
      if (!context) return
      rollbackIssues(client, [context.issue])
    },
    onSuccess: (issue) => writeIssueToCache(client, issue),
    onSettled: (_data, _error, { issue, state }) => {
      if (state && state !== issue.state) void client.invalidateQueries({ queryKey: keys.timeline(issue.key) })
    },
  })
}

type MoveVars = {
  issue: Issue
  state?: IssueState
  after: Issue | null
  before: Issue | null
  /** Every issue the board shows, for the provisional rank. */
  known: Issue[]
}

export function useCreateIssue() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({
      body,
      idempotencyKey,
    }: {
      body: RouteBody<"createIssue">
      idempotencyKey?: string
    }) => api.issues.create(body, idempotencyKey ? { idempotencyKey } : undefined),
    onSuccess: () => client.invalidateQueries({ queryKey: keys.issuesAll }),
  })
}

/** Prefetches an issue and its tasks/timeline/relations on hover or focus for instant opens. */
/** How long a pointer must rest on an issue before its details are prefetched. */
const PREFETCH_INTENT_MS = 180

/** One timer for the whole page, so hovering a new row cancels the last row's prefetch. */
let prefetchTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Prefetch an issue with its tasks and timeline. Hover calls are debounced
 * page-wide: sweeping the pointer down a list only prefetches the issue it
 * settles on, not every row it crosses. Pass `{ now: true }` for explicit
 * intent (keyboard focus, the next item in a queue).
 */
export function usePrefetchIssue() {
  const client = useQueryClient()
  return React.useCallback(
    (ref: string, issue?: Issue, options?: { now?: boolean }) => {
      if (issue) {
        client.setQueryData(keys.issue(issue.key), (prev) => prev ?? issue)
        client.setQueryData(keys.issue(issue.id), (prev) => prev ?? issue)
      }
      if (options?.now) {
        prefetchIssueDetails(client, ref)
        return
      }
      clearTimeout(prefetchTimer)
      prefetchTimer = setTimeout(() => prefetchIssueDetails(client, ref), PREFETCH_INTENT_MS)
    },
    [client]
  )
}

function prefetchIssueDetails(client: QueryClient, ref: string) {
      void client.prefetchQuery({
        queryKey: keys.issue(ref),
        queryFn: ({ signal }) => api.issues.get(ref, { signal }),
        staleTime: 15_000,
      })
      void client.prefetchInfiniteQuery({
        queryKey: keys.tasks(ref),
        queryFn: ({ signal, pageParam }) =>
          api.tasks.list(ref, { cursor: pageParam, limit: PAGE_LIMIT }, { signal }),
        initialPageParam: FIRST_CURSOR,
        getNextPageParam: nextCursorParam,
        staleTime: 10_000,
      })
      void client.prefetchInfiniteQuery({
        queryKey: keys.timeline(ref),
        queryFn: ({ signal, pageParam }) => timelinePage(ref, pageParam, signal),
        initialPageParam: FIRST_CURSOR,
        getNextPageParam: nextCursorParam,
        staleTime: 10_000,
      })
}

export function useBulkUpdateIssues() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async ({ issues: targets, patch }: { issues: Issue[]; patch: UpdateIssue }) => {
      const results = await Promise.allSettled(
        targets.map((issue) => api.issues.update(issue.id, patch))
      )
      const succeeded: Issue[] = []
      const failed: { issue: Issue; error: unknown }[] = []
      results.forEach((res, idx) => {
        if (res.status === "fulfilled") succeeded.push(res.value)
        else failed.push({ issue: targets[idx]!, error: res.reason })
      })
      return { succeeded, failed }
    },
    onMutate: async ({ issues: targets, patch }) => {
      await client.cancelQueries({ queryKey: keys.issuesAll })
      for (const issue of targets) patchIssueInCache(client, issue, patch)
      return { issues: targets }
    },
    onSuccess: ({ succeeded, failed }) => {
      for (const issue of succeeded) writeIssueToCache(client, issue)
      // The optimistic patch was written to every target; refetch the ones the
      // server refused so their pages and drawers stop showing the patch.
      for (const { issue } of failed) {
        void client.invalidateQueries({ queryKey: keys.issue(issue.key) })
        void client.invalidateQueries({ queryKey: keys.issue(issue.id) })
      }
      void client.invalidateQueries({ queryKey: keys.pulseAll })
    },
    onError: (_error, _vars, context) => {
      if (!context) return
      rollbackIssues(client, context.issues)
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: keys.issuesAll })
      void client.invalidateQueries({ queryKey: keys.pulseAll })
    },
  })
}

export function useBulkArchiveIssues() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async ({ issues: targets, archived }: { issues: Issue[]; archived: boolean }) => {
      const results = await Promise.allSettled(
        targets.map((issue) => api.issues.archive(issue.id, { archived }))
      )
      const succeeded: Issue[] = []
      const failed: { issue: Issue; error: unknown }[] = []
      results.forEach((res, idx) => {
        if (res.status === "fulfilled") succeeded.push(res.value)
        else failed.push({ issue: targets[idx]!, error: res.reason })
      })
      return { succeeded, failed }
    },
    onSuccess: ({ succeeded }) => {
      for (const issue of succeeded) writeIssueToCache(client, issue)
      void client.invalidateQueries({ queryKey: keys.issuesAll })
      void client.invalidateQueries({ queryKey: keys.pulseAll })
    },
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
  const [submissionKeys] = React.useState(() => new IdempotencyKeys())
  return useMutation({
    mutationFn: (body: string) => {
      const idempotencyKey = submissionKeys.key("createComment", issueRef, { body })
      return api.comments.create(issueRef, { body }, { idempotencyKey })
    },
    onSuccess: () => {
      submissionKeys.reset("createComment", issueRef)
      return client.invalidateQueries({ queryKey: keys.timeline(issueRef) })
    },
    onError: (error) => {
      submissionKeys.fail(error, "createComment", issueRef)
    },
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
  return useInfiniteQuery({
    queryKey: keys.inbox(unread),
    queryFn: ({ signal, pageParam }) =>
      api.inbox.list({ unread, cursor: pageParam, limit: PAGE_LIMIT }, { signal }),
    initialPageParam: FIRST_CURSOR,
    getNextPageParam: nextCursorParam,
    select: selectInbox,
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
    void client.invalidateQueries({ queryKey: keys.approvals })
    void client.invalidateQueries({ queryKey: keys.pulseAll })
  }, [client, issueRef])
}

/** Lightweight pulse counts for the shell; the full pulse stays opt-in. */
export function usePulseSummary(project?: string) {
  return useQuery({
    queryKey: keys.pulseSummary(project),
    queryFn: ({ signal }) =>
      api.pulse.summary(project ? { project } : {}, { signal }),
    staleTime: 10_000,
    refetchInterval: 30_000,
  })
}

/** Single-roundtrip human-agent pulse: attention queue, active leases, ready queue, health. */
export function usePulse(project?: string, enabled = true) {
  return useQuery({
    queryKey: keys.pulse(project),
    queryFn: ({ signal }) => api.pulse.get(project ? { project } : {}, { signal }),
    enabled,
    staleTime: 10_000,
    refetchInterval: 30_000,
  })
}

/** Tasks held by the approval gate across live projects (people only). */
export function useApprovals(enabled = true) {
  return useInfiniteQuery({
    queryKey: keys.approvals,
    queryFn: ({ signal, pageParam }) =>
      api.approvals.list({ cursor: pageParam, limit: PAGE_LIMIT }, { signal }),
    initialPageParam: FIRST_CURSOR,
    getNextPageParam: nextCursorParam,
    select: selectApprovals,
    enabled,
  })
}

/** Resolves once the approvals list has refetched, so a row can't be acted on twice. */
function invalidateAfterApproval(client: QueryClient, issue: { id: string; key: string }) {
  for (const ref of [issue.key, issue.id]) {
    void client.invalidateQueries({ queryKey: keys.tasks(ref) })
    void client.invalidateQueries({ queryKey: keys.timeline(ref) })
    void client.invalidateQueries({ queryKey: keys.issue(ref) })
  }
  void client.invalidateQueries({ queryKey: keys.issuesAll })
  void client.invalidateQueries({ queryKey: keys.pulseAll })
  return client.invalidateQueries({ queryKey: keys.approvals })
}

/** Approve a task held by the gate; `issue` names the caches to refresh. */
export function useApproveTask() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ task }: { task: string; issue: { id: string; key: string } }) =>
      api.tasks.approve(task),
    onSettled: (_data, _error, { issue }) => invalidateAfterApproval(client, issue),
  })
}

/** Cancel (call off) a task, e.g. one held by the gate that shouldn't run. */
export function useCancelTask() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: ({ task, reason }: { task: string; reason: string; issue: { id: string; key: string } }) =>
      api.tasks.cancel(task, { reason }),
    onSettled: (_data, _error, { issue }) => invalidateAfterApproval(client, issue),
  })
}

/**
 * Every label seen across already-cached issues without triggering a full-list
 * fetch on single-issue pages.
 */
export function useKnownLabels() {
  const client = useQueryClient()
  const collect = React.useCallback(() => {
    const labels = new Set<string>()
    for (const [, data] of client.getQueriesData<CursorPages<Issue>>({
      queryKey: keys.issuesAll,
    })) {
      if (!data) continue
      for (const issue of selectFlattened(data, byId)) {
        issue.labels.forEach((l) => labels.add(l))
      }
    }
    for (const [, issue] of client.getQueriesData<Issue>({ queryKey: ["issue"] })) {
      issue?.labels.forEach((l) => labels.add(l))
    }
    return Array.from(labels).sort()
  }, [client])

  const [labels, setLabels] = React.useState<string[]>(collect)

  React.useEffect(() => {
    const sync = () => {
      const next = collect()
      setLabels((prev) =>
        prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next
      )
    }
    sync()
    return client.getQueryCache().subscribe((event) => {
      const root = event.query.queryKey[0]
      if (root === "issues" || root === "issue") sync()
    })
  }, [client, collect])

  return labels
}

// ── activity ───────────────────────────────────────────────────────────────

export type ActivityFilter = { project: string | null; who: ActivityWho }

/** Entries kept on the page; older ones fall off as new ones arrive. */
const ACTIVITY_MAX = 500

export type ActivityLive = "connecting" | "live" | "offline"

const NO_IDS: ReadonlySet<string> = new Set()

/** The shared SSE stream wakes the feed. Only its own durable cursor advances it. */
export function useActivity(filter: ActivityFilter, enabled = true) {
  const client = useQueryClient()
  const query = useQuery({
    queryKey: keys.activity(filter),
    queryFn: ({ signal }) =>
      api.activity.list(
        { project: filter.project ?? undefined, who: filter.who, limit: 100 },
        { signal }
      ),
    enabled,
    // Kept current by the stream below, not by refetching.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  })
  // Entries that arrived live, after the first read (the page fades them in), per feed.
  const feedKey = `${filter.project ?? ""}:${filter.who}`
  const [arrived, setArrived] = React.useState<{ feed: string; ids: ReadonlySet<string> }>({
    feed: feedKey,
    ids: NO_IDS,
  })
  const loaded = query.data !== undefined

  React.useEffect(() => {
    if (!enabled || !loaded) return
    const queryKey = keys.activity({ project: filter.project, who: filter.who })
    const feed = `${filter.project ?? ""}:${filter.who}`
    const cursorNow = () => client.getQueryData<ActivityPage>(queryKey)?.cursor
    if (!cursorNow()) return

    let disposed = false
    let running = false
    let again = false
    let wakeTimer: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined

    async function catchUp() {
      if (running) {
        again = true
        return
      }
      running = true
      clearTimeout(retry)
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
            return {
              cursor: page.cursor,
              more: false,
              items: [...fresh, ...old.items].slice(0, ACTIVITY_MAX),
            }
          })
          if (added.length) {
            setArrived((previous) => ({
              feed,
              ids: new Set([...(previous.feed === feed ? previous.ids : []), ...added]),
            }))
          }
          // Far behind (a tab back from sleep): keep reading until caught up.
          if (page.more) again = true
        } while (again && !disposed)
      } catch (error) {
        // The cursor is no good any more (database was reset): start the feed over.
        if (!disposed && isApiError(error) && error.status === 400) {
          void client.resetQueries({ queryKey, exact: true })
        } else if (!disposed) {
          retry = setTimeout(catchUp, 5000)
        }
      } finally {
        running = false
      }
    }

    const wake = () => {
      wakeTimer ??= setTimeout(() => {
        wakeTimer = undefined
        void catchUp()
      }, 250)
    }
    window.addEventListener("bord:activity", wake)
    void catchUp()

    return () => {
      disposed = true
      clearTimeout(wakeTimer)
      clearTimeout(retry)
      window.removeEventListener("bord:activity", wake)
    }
  }, [client, enabled, loaded, filter.project, filter.who])

  return {
    query,
    arrived: arrived.feed === feedKey ? arrived.ids : NO_IDS,
  }
}
