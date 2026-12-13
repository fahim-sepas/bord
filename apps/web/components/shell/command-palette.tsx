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

import { StateIcon } from "@/components/common/state-icon"
import { ProjectMark } from "@/components/issue/pickers"
import { useAppCommands } from "@/components/shell/app-commands"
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
import { useSignOut } from "@/lib/auth"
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
  const { data: issues = [] } = useIssues({})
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

  const trimmed = query.trim().toLowerCase()
  const matchingIssues = trimmed
    ? issues
        .filter(
          (i) => i.key.toLowerCase().includes(trimmed) || i.title.toLowerCase().includes(trimmed)
        )
        .slice(0, 8)
    : issues.slice(0, 5)

  return (
    <Command
      query={query}
      onQueryChange={(next) => onQueryChange(next)}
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
        {matchingIssues.length ? (
          <CommandGroup heading={trimmed ? "Issues" : "Recent issues"}>
            {matchingIssues.map((issue) => (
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
    </Command>
  )
}
