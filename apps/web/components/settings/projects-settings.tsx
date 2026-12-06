"use client"

import type { Project } from "@bord/contracts"
import {
  ArchiveIcon,
  DotsThreeIcon,
  FolderIcon,
  FolderPlusIcon,
  PencilSimpleIcon,
  PlusIcon,
} from "@phosphor-icons/react"
import * as React from "react"
import { cn } from "cn"

import { errorMessage } from "@/lib/api"
import {
  useArchivedProjects,
  useMe,
  useProjects,
  useUpdateProject,
} from "@/lib/queries"
import { ProjectMark } from "@/components/issue/pickers"
import { NewProjectDialog } from "@/components/projects/new-project-dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { toast } from "@/components/ui/toast"
import { QueryError } from "@/components/common/not-available"

export function ProjectsSettings() {
  const { data: me, isLoading } = useMe()
  const isAdmin = me?.user.role === "admin"

  if (isLoading) {
    return (
      <div className="flex flex-col gap-2">
        <Skeleton className="h-10 w-64 rounded-md" />
        {[0, 1, 2].map((row) => (
          <Skeleton key={row} className="h-16 w-full rounded-lg" />
        ))}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <ProjectsOverview isAdmin={isAdmin} />
    </div>
  )
}

function ProjectsOverview({ isAdmin }: { isAdmin: boolean }) {
  const projects = useProjects()
  const [showArchived, setShowArchived] = React.useState(false)
  const archived = useArchivedProjects(showArchived)
  const gate = useUpdateProject()
  const archive = useUpdateProject()
  /** Projects whose gate switch is saving: one per row, not one for the page. */
  const [gatePending, setGatePending] = React.useState<ReadonlySet<string>>(
    new Set()
  )

  const [createOpen, setCreateOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<Project | null>(null)
  // Kept while the dialog closes so its text doesn't blank out.
  const [archiveTarget, setArchiveTarget] = React.useState<{
    project: Project
    archived: boolean
  } | null>(null)
  const [archiveOpen, setArchiveOpen] = React.useState(false)

  async function setGate(project: Project, checked: boolean) {
    if (gatePending.has(project.id)) return
    setGatePending((set) => new Set(set).add(project.id))
    try {
      const next = await gate.mutateAsync({
        project: project.key,
        patch: { requireAgentTaskApproval: checked },
      })
      toast.success(
        next.requireAgentTaskApproval
          ? `Approval gate on for ${next.key}`
          : `Approval gate off for ${next.key}`
      )
    } catch (error) {
      toast.error(errorMessage(error))
    } finally {
      setGatePending((set) => {
        const rest = new Set(set)
        rest.delete(project.id)
        return rest
      })
    }
  }

  function confirmArchive() {
    if (!archiveTarget) return
    const { project, archived: nextArchived } = archiveTarget
    archive.mutate(
      { project: project.key, patch: { archived: nextArchived } },
      {
        onSuccess: (next) => {
          setArchiveOpen(false)
          toast.success(
            next.archived ? `Archived ${next.key}` : `Restored ${next.key}`
          )
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    )
  }

  const live = projects.data ?? []
  const archivedItems = archived.data ?? []

  return (
    <>
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Projects</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Projects group issues and each one gets a board. Archived projects
            drop out of lists and pickers; their issues are kept.
          </p>
          {!isAdmin ? (
            <p className="mt-1 text-xs text-muted-foreground">
              Only admins can create, edit or archive projects.
            </p>
          ) : null}
        </div>
        {isAdmin ? (
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <PlusIcon />
            New project
          </Button>
        ) : null}
      </div>

      {projects.isLoading ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      ) : projects.error ? (
        <QueryError error={projects.error} what="Projects" />
      ) : live.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderIcon />
            </EmptyMedia>
            <EmptyTitle>No projects yet</EmptyTitle>
            <EmptyDescription>
              {isAdmin
                ? "Create one to start filing issues and running a board."
                : "An admin hasn't created a project yet."}
            </EmptyDescription>
          </EmptyHeader>
          {isAdmin ? (
            <EmptyContent>
              <Button size="sm" onClick={() => setCreateOpen(true)}>
                <FolderPlusIcon />
                New project
              </Button>
            </EmptyContent>
          ) : null}
        </Empty>
      ) : (
        <ItemGroup className="gap-2" aria-label="Live projects">
          {live.map((project) => (
            <ProjectRow
              key={project.id}
              project={project}
              isAdmin={isAdmin}
              gatePending={gatePending.has(project.id)}
              onEdit={() => setEditing(project)}
              onGateChange={(checked) => void setGate(project, checked)}
              onArchive={() => {
                setArchiveTarget({ project, archived: true })
                setArchiveOpen(true)
              }}
            />
          ))}
        </ItemGroup>
      )}

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold">Archived</h3>
            <p className="text-xs text-muted-foreground">
              Hidden from sidebars, pickers and filters, but their issues are
              kept.
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowArchived((current) => !current)}
            aria-expanded={showArchived}
          >
            <ArchiveIcon />
            {showArchived ? "Hide archived" : "Show archived"}
          </Button>
        </div>
        {showArchived ? (
          archived.isLoading ? (
            <Skeleton className="h-16 w-full rounded-lg" />
          ) : archived.error ? (
            <QueryError error={archived.error} what="Archived projects" />
          ) : archivedItems.length === 0 ? (
            <p className="rounded-lg border border-dashed px-3 py-4 text-xs text-muted-foreground">
              Nothing archived.
            </p>
          ) : (
            <ItemGroup className="gap-2" aria-label="Archived projects">
              {archivedItems.map((project) => (
                <ProjectRow
                  key={project.id}
                  project={project}
                  isAdmin={isAdmin}
                  gatePending={gatePending.has(project.id)}
                  onEdit={() => setEditing(project)}
                  onGateChange={(checked) => void setGate(project, checked)}
                  onArchive={() => {
                    setArchiveTarget({ project, archived: false })
                    setArchiveOpen(true)
                  }}
                />
              ))}
            </ItemGroup>
          )
        ) : null}
      </section>

      <NewProjectDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        navigateOnCreate={false}
      />

      {editing ? (
        <EditProjectDialog
          key={editing.id}
          project={editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
        />
      ) : null}

      <AlertDialog
        open={archiveOpen}
        onOpenChange={(open) => {
          if (!open && !archive.isPending) setArchiveOpen(false)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {archiveTarget?.archived
                ? `Archive ${archiveTarget.project.key}?`
                : `Restore ${archiveTarget?.project.key}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {archiveTarget?.archived ? (
                <>
                  <span className="font-mono">{archiveTarget.project.key}</span>{" "}
                  drops out of sidebars, pickers and filters. Its issues, tasks
                  and history are kept, and you can restore it at any time.
                </>
              ) : (
                <>
                  <span className="font-mono">
                    {archiveTarget?.project.key}
                  </span>{" "}
                  becomes a live project again and shows up in sidebars, pickers
                  and filters.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={archiveTarget?.archived ? "destructive" : "default"}
              onClick={confirmArchive}
              disabled={archive.isPending}
            >
              {archiveTarget?.archived ? "Archive project" : "Restore project"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function ProjectRow({
  project,
  isAdmin,
  gatePending,
  onEdit,
  onGateChange,
  onArchive,
}: {
  project: Project
  isAdmin: boolean
  gatePending: boolean
  onEdit: () => void
  onGateChange: (checked: boolean) => void
  onArchive: () => void
}) {
  return (
    <Item
      variant="outline"
      className={cn("flex-nowrap", project.archived && "opacity-70")}
    >
      <ItemMedia variant="icon" className="size-8 rounded-md bg-muted">
        <ProjectMark projectKey={project.key} />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="w-full min-w-0">
          <span className="truncate">{project.name}</span>
          <Badge variant="outline" className="shrink-0 font-mono font-normal">
            {project.key}
          </Badge>
          {project.archived ? (
            <Badge variant="outline" className="shrink-0 font-normal">
              Archived
            </Badge>
          ) : null}
        </ItemTitle>
        <ItemDescription className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className="min-w-0 truncate">
            {project.description || "No description"}
          </span>
          <span className="text-muted-foreground/60" aria-hidden>
            ·
          </span>
          <span>
            Approval gate {project.requireAgentTaskApproval ? "on" : "off"}
          </span>
        </ItemDescription>
      </ItemContent>
      {isAdmin ? (
        <ItemActions>
          <Switch
            checked={project.requireAgentTaskApproval}
            onCheckedChange={onGateChange}
            disabled={gatePending}
            aria-label={`Approval gate for ${project.name}`}
            title="Agent-created tasks wait for a person to approve them"
          />
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`${project.name} actions`}
                />
              }
            >
              <DotsThreeIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={onEdit}>
                <PencilSimpleIcon />
                Edit name and description
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant={project.archived ? "default" : "destructive"}
                onSelect={onArchive}
              >
                <ArchiveIcon />
                {project.archived ? "Restore project" : "Archive project"}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ItemActions>
      ) : null}
    </Item>
  )
}

function EditProjectDialog({
  project,
  onOpenChange,
}: {
  project: Project
  onOpenChange: (open: boolean) => void
}) {
  const update = useUpdateProject()
  const formId = React.useId()
  const [name, setName] = React.useState(project.name)
  const [description, setDescription] = React.useState(project.description)
  const [submitted, setSubmitted] = React.useState(false)
  const nameError = submitted && !name.trim() ? "A name is required." : null

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!name.trim()) return
    update.mutate(
      {
        project: project.key,
        patch: { name: name.trim(), description: description.trim() },
      },
      {
        onSuccess: () => {
          toast.success("Project updated")
          onOpenChange(false)
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    )
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit {project.key}</DialogTitle>
          <DialogDescription>
            The key can&apos;t change: issue keys and the board channel are
            derived from it.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} onSubmit={handleSubmit}>
          <FieldGroup>
            <Field data-invalid={Boolean(nameError)}>
              <FieldLabel htmlFor={`${formId}-name`}>Name</FieldLabel>
              <Input
                id={`${formId}-name`}
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="off"
                aria-invalid={Boolean(nameError)}
              />
              {nameError ? <FieldError>{nameError}</FieldError> : null}
            </Field>
            <Field>
              <FieldLabel htmlFor={`${formId}-description`}>
                Description
              </FieldLabel>
              <Textarea
                id={`${formId}-description`}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                rows={3}
              />
            </Field>
          </FieldGroup>
        </form>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={update.isPending}>
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
