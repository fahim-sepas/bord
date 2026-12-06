"use client"

import type { CreateIssue } from "@bord/contracts"
import * as React from "react"

export type NewIssueDefaults = Partial<Omit<CreateIssue, "title">>

type AppCommands = {
  openNewIssue: (defaults?: NewIssueDefaults) => void
  openNewProject: () => void
  openPalette: () => void
}

const AppCommandsContext = React.createContext<AppCommands | null>(null)

export function AppCommandsProvider({
  value,
  children,
}: {
  value: AppCommands
  children: React.ReactNode
}) {
  return <AppCommandsContext.Provider value={value}>{children}</AppCommandsContext.Provider>
}

export function useAppCommands() {
  const context = React.useContext(AppCommandsContext)
  if (!context) throw new Error("useAppCommands must be used inside the app shell")
  return context
}

/** Pages announce the project they show so "New issue" defaults to it. */
const CurrentProjectContext = React.createContext<{
  projectId: string | null
  setProjectId: (id: string | null) => void
}>({ projectId: null, setProjectId: () => {} })

export function CurrentProjectProvider({ children }: { children: React.ReactNode }) {
  const [projectId, setProjectId] = React.useState<string | null>(null)
  const value = React.useMemo(() => ({ projectId, setProjectId }), [projectId])
  return <CurrentProjectContext.Provider value={value}>{children}</CurrentProjectContext.Provider>
}

export function useCurrentProject() {
  return React.useContext(CurrentProjectContext).projectId
}

export function useAnnounceProject(projectId: string | null | undefined) {
  const { setProjectId } = React.useContext(CurrentProjectContext)
  React.useEffect(() => {
    setProjectId(projectId ?? null)
    return () => setProjectId(null)
  }, [projectId, setProjectId])
}
