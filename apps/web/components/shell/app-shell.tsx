"use client"

import { MagnifyingGlassIcon, PlusIcon } from "@phosphor-icons/react"
import { useShortcut } from "@ui-sdk/react/shortcuts"
import { usePathname, useRouter } from "next/navigation"
import * as React from "react"

import { AgentPulseDock } from "@/components/agents/agent-pulse-dock"
import { NewIssueDialog } from "@/components/issues/new-issue-dialog"
import { LiveUpdates, useLiveStatus } from "@/components/live-updates"
import { NewProjectDialog } from "@/components/projects/new-project-dialog"
import {
  AppCommandsProvider,
  CurrentProjectProvider,
  useAppCommands,
  useCurrentProject,
  type NewIssueDefaults,
} from "@/components/shell/app-commands"
import { AppSidebar } from "@/components/shell/app-sidebar"
import { CommandPalette } from "@/components/shell/command-palette"
import { ShortcutsDialog } from "@/components/shell/shortcuts-dialog"
import { Button } from "@/components/ui/button"
import { Kbd } from "@/components/ui/kbd"
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { errorMessage, isUnauthorized } from "@/lib/api"
import { useAuthConfig } from "@/lib/auth"
import { authClient } from "@/lib/auth-client"
import { useMe } from "@/lib/queries"

export function AppShell({ children }: { children: React.ReactNode }) {
  return (
    <AuthGate>
      <CurrentProjectProvider>
        <LiveUpdates>
          <Shell>{children}</Shell>
        </LiveUpdates>
      </CurrentProjectProvider>
    </AuthGate>
  )
}

/**
 * Keeps a better-auth session alive: the api only reads sessions, so the
 * sliding expiry (and its refreshed cookie) comes from get-session, which
 * useSession calls on mount and when the window regains focus.
 */
function SessionRefresh() {
  authClient.useSession()
  return null
}

function AuthGate({ children }: { children: React.ReactNode }) {
  const { data: authConfig } = useAuthConfig()
  const me = useMe()
  const router = useRouter()
  const pathname = usePathname()
  const unauthorized = me.isError && isUnauthorized(me.error)

  React.useEffect(() => {
    if (unauthorized) router.replace(`/login?next=${encodeURIComponent(pathname)}`)
  }, [unauthorized, router, pathname])

  if (me.isPending || unauthorized) {
    return (
      <div className="grid min-h-svh place-items-center" aria-busy>
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    )
  }
  if (me.isError) {
    return (
      <div className="grid min-h-svh place-items-center p-6 text-center">
        <div className="max-w-sm space-y-2">
          <p className="text-sm font-medium">Can&apos;t reach the bord API</p>
          <p className="text-xs text-muted-foreground">{errorMessage(me.error)}</p>
          <Button variant="outline" onClick={() => void me.refetch()}>
            Try again
          </Button>
        </div>
      </div>
    )
  }
  return (
    <>
      {authConfig?.provider === "better-auth" ? <SessionRefresh /> : null}
      {children}
    </>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const currentProject = useCurrentProject()
  const [paletteOpen, setPaletteOpen] = React.useState(false)
  const [newIssue, setNewIssue] = React.useState<{ open: boolean; defaults?: NewIssueDefaults }>({
    open: false,
  })
  const [newProjectOpen, setNewProjectOpen] = React.useState(false)
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false)

  const commands = React.useMemo(
    () => ({
      openNewIssue: (defaults?: NewIssueDefaults) => setNewIssue({ open: true, defaults }),
      openNewProject: () => setNewProjectOpen(true),
      openPalette: () => setPaletteOpen(true),
    }),
    []
  )

  const openNewIssueHere = () =>
    commands.openNewIssue(currentProject ? { project: currentProject } : undefined)

  useShortcut("mod+k", () => setPaletteOpen((o) => !o), {
    description: "Command palette",
    allowInInput: true,
  })
  useShortcut("c", openNewIssueHere, { description: "New issue" })
  useShortcut("/", () => setPaletteOpen(true), { description: "Search" })
  // "g" then a letter jumps, Linear-style; shortcuts have no sequences, so time the prefix.
  const goPressedAt = React.useRef(0)
  const afterG = () => Date.now() - goPressedAt.current < 1200
  // Registered once: a second registration of the same key would make "g g" ambiguous.
  useShortcut(
    "g",
    () => {
      if (afterG()) {
        goPressedAt.current = 0
        router.push("/agents")
      } else {
        goPressedAt.current = Date.now()
      }
    },
    { description: "Go to…" }
  )
  // Each jump resets the prefix so a fast second key can't trigger another "g" route.
  const goTo = (href: string) => () => {
    goPressedAt.current = 0
    router.push(href)
  }
  useShortcut("i", goTo("/inbox"), { description: "Go to inbox", when: afterG })
  useShortcut("f", goTo("/focus"), { description: "Go to Focus Mode", when: afterG })
  useShortcut("m", goTo("/my-issues"), { description: "Go to my issues", when: afterG })
  useShortcut("a", goTo("/"), { description: "Go to all issues", when: afterG })
  useShortcut("t", goTo("/activity"), { description: "Go to activity", when: afterG })
  useShortcut("shift+/", () => setShortcutsOpen((o) => !o), {
    description: "Keyboard shortcuts",
  })

  return (
    <AppCommandsProvider value={commands}>
      <SidebarProvider className="h-svh overflow-hidden">
        <AppSidebar />
        <SidebarInset className="min-w-0 overflow-hidden">
          <TopBar onNewIssue={openNewIssueHere} />
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
        </SidebarInset>
      </SidebarProvider>
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onNewIssue={openNewIssueHere}
        onShowShortcuts={() => setShortcutsOpen(true)}
      />
      <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
      <NewIssueDialog
        open={newIssue.open}
        defaults={newIssue.defaults}
        onOpenChange={(open) => setNewIssue((s) => ({ ...s, open }))}
      />
      <NewProjectDialog open={newProjectOpen} onOpenChange={setNewProjectOpen} />
    </AppCommandsProvider>
  )
}

function TopBar({ onNewIssue }: { onNewIssue: () => void }) {
  const { openPalette } = useAppCommands()
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
      <SidebarTrigger aria-label="Toggle sidebar" />
      <button
        type="button"
        onClick={openPalette}
        aria-keyshortcuts="Meta+K Control+K"
        className="flex h-8 w-full max-w-md items-center gap-2 rounded-md border border-input bg-input/20 px-2.5 text-xs text-muted-foreground transition-colors outline-none hover:bg-input/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 dark:bg-input/30"
      >
        <MagnifyingGlassIcon className="size-3.5" aria-hidden />
        <span className="truncate">Search or jump to…</span>
        <Kbd className="ml-auto hidden sm:inline-flex">⌘K</Kbd>
      </button>
      <div className="ml-auto flex items-center gap-2">
        <AgentPulseDock />
        <LiveIndicator />
        <Button onClick={onNewIssue} aria-keyshortcuts="C">
          <PlusIcon />
          <span className="hidden sm:inline">New issue</span>
          <Kbd className="hidden bg-primary-foreground/15 text-primary-foreground sm:inline-flex">C</Kbd>
        </Button>
      </div>
    </header>
  )
}

const LIVE_COPY = {
  connecting: { dot: "bg-muted-foreground/50", text: "Connecting…" },
  live: { dot: "bg-emerald-500", text: "Live: updates appear as they happen" },
  offline: { dot: "bg-amber-500 animate-pulse", text: "Reconnecting to live updates…" },
  unavailable: { dot: "bg-muted-foreground/40", text: "Live updates aren't available yet; refresh to see changes" },
} as const

function LiveIndicator() {
  const status = useLiveStatus()
  const copy = LIVE_COPY[status]
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="status"
            tabIndex={0}
            className="flex size-7 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
          />
        }
      >
        <span aria-hidden className={`size-2 rounded-full ${copy.dot}`} />
        <span className="sr-only">{copy.text}</span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{copy.text}</TooltipContent>
    </Tooltip>
  )
}
