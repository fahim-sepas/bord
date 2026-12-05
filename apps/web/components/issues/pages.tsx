"use client"

import { FunnelIcon, UserCircleIcon } from "@phosphor-icons/react"

import { QueryError } from "@/components/common/not-available"
import { ProjectMark } from "@/components/issue/pickers"
import { IssuesView } from "@/components/issues/issues-view"
import { useAnnounceProject } from "@/components/shell/app-commands"
import { Skeleton } from "@/components/ui/skeleton"
import { savedFilterToFilter } from "@/lib/filters"
import { useProject, useSavedViews } from "@/lib/queries"

export function MyIssues() {
  return (
    <IssuesView
      title="My issues"
      icon={<UserCircleIcon className="size-4 text-muted-foreground" aria-hidden />}
      base={{ assignee: ["me"] }}
      hidden={["assignee"]}
    />
  )
}

export function ProjectIssues({ projectKey }: { projectKey: string }) {
  const project = useProject(projectKey)
  useAnnounceProject(project.data?.id)

  if (project.isPending) return <HeaderSkeleton />
  if (project.isError) return <QueryError error={project.error} what="Project" className="m-4" />
  const p = project.data
  return (
    <IssuesView
      key={p.id}
      title={p.name}
      icon={<ProjectMark projectKey={p.key} className="h-5 min-w-5 text-[0.5625rem]" />}
      base={{ project: [p.key] }}
      hidden={["project"]}
      project={p}
      description={
        p.description ? (
          <p className="line-clamp-1 text-xs text-muted-foreground">{p.description}</p>
        ) : null
      }
    />
  )
}

export function SavedViewIssues({ viewId }: { viewId: string }) {
  const views = useSavedViews()
  const view = views.data?.find((v) => v.id === viewId)

  if (views.isPending) return <HeaderSkeleton />
  if (views.isError) return <QueryError error={views.error} what="Saved views" className="m-4" />
  if (!view) {
    return (
      <p className="m-6 text-sm text-muted-foreground">
        This view doesn&apos;t exist anymore. It may have been deleted.
      </p>
    )
  }
  return (
    <IssuesView
      key={view.id}
      title={view.name}
      icon={<FunnelIcon className="size-4 text-muted-foreground" aria-hidden />}
      initial={savedFilterToFilter(view.filter)}
      initialLayout={view.layout === "kanban" ? "board" : "list"}
    />
  )
}

function HeaderSkeleton() {
  return (
    <div className="flex h-12 items-center gap-2 border-b px-4">
      <Skeleton className="size-4" />
      <Skeleton className="h-3.5 w-32" />
    </div>
  )
}
