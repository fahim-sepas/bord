"use client"

import {
  CrosshairIcon,
  FolderIcon,
  FunnelIcon,
  GearIcon,
  KanbanIcon,
  KeyboardIcon,
  MoonIcon,
  PlusIcon,
  PulseIcon,
  RobotIcon,
  RowsIcon,
  SealCheckIcon,
  SignOutIcon,
  SquaresFourIcon,
  TrayIcon,
  UserCircleIcon,
  UsersIcon,
} from "@phosphor-icons/react"
import { usePreference } from "@ui-sdk/react/preferences"
import { useRouter } from "next/navigation"
import { useTheme } from "next-themes"
import * as React from "react"

import { Continuation } from "@/components/common/continuation"
import { StateIcon } from "@/components/common/state-icon"
import { ProjectMark } from "@/components/issue/pickers"
import { useAppCommands } from "@/components/shell/app-commands"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command"
import { Spinner } from "@/components/ui/spinner"
import { useSignOut } from "@/lib/auth"
import { continuationOf, countWithMore } from "@/lib/pagination"
import { densityPreference } from "@/lib/preferences"
import { useIssues, useMe, useProjects, useSavedViews } from "@/lib/queries"

export function CommandPalette({
  open,
  onOpenChange,
  onNewIssue,
  onShowShortcuts,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onNewIssue: () => void
  onShowShortcuts?: () => void
}) {
  const [query, setQuery] = React.useState("")

  return (
    <CommandDialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next)
        if (!next) setQuery("")
      }}
      title="Command palette"
      description="Jump to an issue, project or view, or run a command."
      className="sm:max-w-xl"
    >
      {/* Only mounted while open: useIssues({}) must not fetch on every page load. */}
      {open ? (
        <CommandPaletteBody
          query={query}
          onQueryChange={setQuery}
          onDone={() => {
            onOpenChange(false)
            setQuery("")
          }}
          onNewIssue={onNewIssue}
          onShowShortcuts={onShowShortcuts}
        />
      ) : null}
    </CommandDialog>
  )
}

function CommandPaletteBody({
  query,
  onQueryChange,
  onDone,
  onNewIssue,
  onShowShortcuts,
}: {
  query: string
  onQueryChange: (query: string) => void
  onDone: () => void
  onNewIssue: () => void
  onShowShortcuts?: () => void
}) {
  const router = useRouter()
  const signOut = useSignOut()
  const { openNewProject } = useAppCommands()
  const { resolvedTheme, setTheme } = useTheme()
  const { value: density } = usePreference(densityPreference)
  const { data: me } = useMe()
  const { data: projects = [] } = useProjects()
  const { data: views = [] } = useSavedViews()
  const trimmed = query.trim()
  const [debouncedSearch, setDebouncedSearch] = React.useState(trimmed)
  React.useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(trimmed), trimmed ? 200 : 0)
    return () => clearTimeout(timer)
  }, [trimmed])
  const searching = trimmed.length > 0
  const pendingSearch = trimmed !== debouncedSearch
  const issuesQuery = useIssues({ q: debouncedSearch || undefined })
  const issuesPage = continuationOf(issuesQuery)
  const issues = issuesQuery.data ?? []
  const issuesLoading = pendingSearch || issuesQuery.isPending
  const issuesError = issuesQuery.isError && !issuesQuery.data
  const isAdmin = me?.user.role === "admin"

  const go = (href: string) => () => router.push(href)
  const actions = new Map<string, () => void>([
    ["new-issue", onNewIssue],
    ["focus", go("/focus")],
    ["agents", go("/agents")],
    ["inbox", go("/inbox")],
    ["approvals", go("/approvals")],
    ["my-issues", go("/my-issues")],
    ["all-issues", go("/")],
    ["activity", go("/activity")],
    ["settings", go("/settings")],
    ["projects-settings", go("/settings/projects")],
    ["theme", () => setTheme(resolvedTheme === "dark" ? "light" : "dark")],
    [
      "density",
      () => densityPreference.set(density === "compact" ? "comfortable" : "compact"),
    ],
    ["shortcuts", () => onShowShortcuts?.()],
    ["logout", () => void signOut()],
    ["search", go(`/?q=${encodeURIComponent(query.trim())}`)],
  ])
  if (isAdmin) {
    actions.set("new-project", openNewProject)
    actions.set("people-settings", go("/settings/people"))
  }

  const shownIssues = searching ? issues : issues.slice(0, 5)

  return (
    <Command
      query={query}
      onQueryChange={(next) => onQueryChange(next)}
      filter={(item, search) => {
        const value = String(item.value)
        // Issue results are already filtered and ranked by the server query.
        if (value.startsWith("issue:")) return 1
        const needle = search.trim().toLowerCase()
        if (!needle) return 1
        const haystack = `${item.label ?? value} ${(item.keywords ?? []).join(" ")}`.toLowerCase()
        return needle.split(/\s+/).every((part) => haystack.includes(part)) ? 1 : 0
      }}
      status={issuesLoading ? "loading" : issuesError ? "error" : "idle"}
      onAction={(value) => {
        onDone()
        const action = actions.get(value)
        if (action) return void action()
        if (value.startsWith("issue:")) router.push(`/issues/${value.slice(6)}`)
        else if (value.startsWith("project:")) router.push(`/projects/${value.slice(8)}`)
        else if (value.startsWith("board:")) router.push(`/projects/${value.slice(6)}?layout=board`)
        else if (value.startsWith("view:")) router.push(`/views/${value.slice(5)}`)
      }}
    >
      <CommandInput placeholder="Search issues, projects, commands…" autoFocus />
      <CommandEmpty>No matching issues or commands.</CommandEmpty>
      <CommandList>
        {issuesLoading ? (
          <CommandGroup heading={searching ? "Issues" : "Recent issues"}>
            <div
              role="status"
              className="flex items-center gap-2 px-2.5 py-2 text-xs text-muted-foreground"
            >
              <Spinner className="size-3.5" />
              {searching ? "Searching issues…" : "Loading recent issues…"}
            </div>
          </CommandGroup>
        ) : issuesError ? (
          <CommandGroup heading={searching ? "Issues" : "Recent issues"}>
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-xs text-destructive"
            >
              Couldn&apos;t search issues.
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void issuesQuery.refetch()}
              >
                Retry
              </Button>
            </div>
          </CommandGroup>
        ) : shownIssues.length ? (
          <CommandGroup
            heading={
              searching
                ? `Issues (${countWithMore(issues.length, issuesPage.hasNextPage)} loaded)`
                : "Recent issues"
            }
          >
            {shownIssues.map((issue) => (
              <CommandItem
                key={issue.id}
                value={`issue:${issue.key}`}
                label={`${issue.key} ${issue.title}`}
              >
                <StateIcon state={issue.state} />
                <span className="w-14 shrink-0 font-mono text-[0.6875rem] text-muted-foreground">
                  {issue.key}
                </span>
                <span className="truncate">{issue.title}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        ) : searching ? (
          <CommandGroup heading="Issues">
            <p role="status" className="px-2.5 py-2 text-xs text-muted-foreground">
              No matching issues loaded. Try searching all issues.
            </p>
          </CommandGroup>
        ) : null}
        <CommandGroup heading="Actions">
          <CommandItem value="new-issue" label="Create new issue">
            <PlusIcon />
            Create new issue
            <CommandShortcut>C</CommandShortcut>
          </CommandItem>
          {isAdmin ? (
            <CommandItem value="new-project" label="Create new project" keywords={["project", "create"]}>
              <PlusIcon />
              Create new project
            </CommandItem>
          ) : null}
          {trimmed ? (
            <CommandItem value="search" label={`Search issues for ${query}`} keywords={[query]}>
              <FunnelIcon />
              Search issues for “{query.trim()}”
            </CommandItem>
          ) : null}
          <CommandItem value="theme" label="Toggle dark mode" keywords={["theme", "light", "dark"]}>
            <MoonIcon />
            Toggle dark mode
          </CommandItem>
          <CommandItem
            value="density"
            label="Toggle compact density"
            keywords={["density", "compact", "comfortable", "rows"]}
          >
            <RowsIcon />
            {density === "compact" ? "Switch to comfortable density" : "Switch to compact density"}
          </CommandItem>
          <CommandItem
            value="shortcuts"
            label="Keyboard shortcuts"
            keywords={["keys", "help", "hotkeys"]}
          >
            <KeyboardIcon />
            Keyboard shortcuts
            <CommandShortcut>?</CommandShortcut>
          </CommandItem>
          <CommandItem value="logout" label="Sign out" keywords={["logout", "switch user"]}>
            <SignOutIcon />
            Sign out / switch user
          </CommandItem>
        </CommandGroup>
        <CommandGroup heading="Go to">
          <CommandItem
            value="focus"
            label="Focus Mode"
            keywords={["triage", "decisions", "unblock", "questions", "review"]}
          >
            <CrosshairIcon />
            Focus Mode
            <CommandShortcut>G F</CommandShortcut>
          </CommandItem>
          <CommandItem
            value="agents"
            label="Agent Fleet"
            keywords={["fleet", "leases", "pulse", "mission control"]}
          >
            <RobotIcon />
            Agent Fleet
            <CommandShortcut>G G</CommandShortcut>
          </CommandItem>
          <CommandItem value="inbox" label="Inbox">
            <TrayIcon />
            Inbox
            <CommandShortcut>G I</CommandShortcut>
          </CommandItem>
          <CommandItem value="approvals" label="Approvals" keywords={["approve", "gate", "tasks"]}>
            <SealCheckIcon />
            Approvals
          </CommandItem>
          <CommandItem value="my-issues" label="My issues">
            <UserCircleIcon />
            My issues
            <CommandShortcut>G M</CommandShortcut>
          </CommandItem>
          <CommandItem value="all-issues" label="All issues">
            <SquaresFourIcon />
            All issues
            <CommandShortcut>G A</CommandShortcut>
          </CommandItem>
          <CommandItem value="activity" label="Activity" keywords={["agents", "feed", "live"]}>
            <PulseIcon />
            Activity
            <CommandShortcut>G T</CommandShortcut>
          </CommandItem>
          <CommandItem value="settings" label="Settings" keywords={["agent keys", "webhooks"]}>
            <GearIcon />
            Settings
          </CommandItem>
          <CommandItem
            value="projects-settings"
            label="Project settings"
            keywords={["projects", "archive", "approval gate"]}
          >
            <FolderIcon />
            Project settings
          </CommandItem>
          {isAdmin ? (
            <CommandItem
              value="people-settings"
              label="People settings"
              keywords={["people", "users", "members", "admins", "roles"]}
            >
              <UsersIcon />
              People settings
            </CommandItem>
          ) : null}
        </CommandGroup>
        {projects.length ? (
          <CommandGroup heading="Projects">
            {projects.flatMap((project) => [
              <CommandItem
                key={project.id}
                value={`project:${project.key}`}
                label={`${project.name} ${project.key}`}
              >
                <ProjectMark projectKey={project.key} />
                {project.name}
              </CommandItem>,
              <CommandItem
                key={`${project.id}-board`}
                value={`board:${project.key}`}
                label={`${project.name} board kanban`}
              >
                <KanbanIcon />
                {project.name} board
              </CommandItem>,
            ])}
          </CommandGroup>
        ) : null}
        {views.length ? (
          <CommandGroup heading="Saved views">
            {views.map((view) => (
              <CommandItem key={view.id} value={`view:${view.id}`} label={view.name}>
                <FunnelIcon />
                {view.name}
              </CommandItem>
            ))}
          </CommandGroup>
        ) : null}
      </CommandList>
      {searching && !issuesLoading && !issuesError ? (
        <Continuation
          query={issuesQuery}
          label="issues"
          loadedCount={issues.length}
          compact
          className="shrink-0 border-t px-2 py-1.5"
        />
      ) : null}
    </Command>
  )
}
