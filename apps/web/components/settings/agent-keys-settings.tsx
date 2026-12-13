"use client"

import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import type { AgentKey, CreatedAgentKey } from "@bord/contracts"
import {
  CopyIcon,
  PlusIcon,
  RobotIcon,
  WarningIcon,
} from "@phosphor-icons/react"
import { cn } from "cn"

import { api, errorMessage } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { timeAgo } from "@/lib/format"
import {
  keys,
  useArchivedProjects,
  useMe,
  useProjects,
  useUserMap,
} from "@/lib/queries"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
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
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import {
  Field,
  FieldDescription,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { toast } from "@/components/ui/toast"
import { QueryError } from "@/components/common/not-available"

const NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9-]{0,31}$/

export function AgentKeysSettings() {
  const client = useQueryClient()
  const { data: me } = useMe()
  const userMap = useUserMap()
  const projects = useProjects().data ?? []
  const archivedProjects = useArchivedProjects().data ?? []
  const isAdmin = me?.user.role === "admin"

  const [showAll, setShowAll] = React.useState(false)
  const [dialogOpen, setDialogOpen] = React.useState(false)
  const [name, setName] = React.useState("")
  const [projectId, setProjectId] = React.useState("all")
  const [submitted, setSubmitted] = React.useState(false)
  const [created, setCreated] = React.useState<CreatedAgentKey | null>(null)

  const list = useQuery({
    queryKey: keys.agentKeys(showAll),
    queryFn: () =>
      // No `revoked` filter: live and revoked keys (revoked ones render dimmed).
      // `revoked: true` would return only revoked keys.
      api.agentKeys.list({ all: showAll || undefined }),
  })

  const create = useMutation({
    mutationFn: (body: { name: string; projectId: string | null }) =>
      api.agentKeys.create(body),
    onSuccess: (key) => {
      setCreated(key)
      void client.invalidateQueries({ queryKey: keys.agentKeysAll })
    },
    onError: (error) => toast.error(errorMessage(error)),
  })

  const revoke = useMutation({
    mutationFn: (id: string) => api.agentKeys.revoke(id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: keys.agentKeysAll })
      toast.success("Agent key revoked")
    },
    onError: (error) => toast.error(errorMessage(error)),
  })

  const nameError = !name
    ? submitted
      ? "A name is required."
      : null
    : !NAME_PATTERN.test(name)
      ? "Use a letter, then letters, digits or hyphens (max 32)."
      : null

  function resetForm() {
    setName("")
    setProjectId("all")
    setSubmitted(false)
    setCreated(null)
    create.reset()
  }

  function handleOpenChange(open: boolean) {
    setDialogOpen(open)
    if (!open) resetForm()
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!NAME_PATTERN.test(name)) return
    create.mutate({
      name,
      projectId: projectId === "all" ? null : projectId,
    })
  }

  async function copyKey(key: string) {
    const copied = await copyText(key)
    if (copied) toast.success("Copied")
    else toast.error("Couldn't copy to the clipboard")
  }

  const projectItems = [
    { value: "all", label: "All projects" },
    ...projects.map((project) => ({
      value: project.id,
      label: `${project.key} · ${project.name}`,
    })),
  ]

  const items = list.data?.items ?? []

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">Agent keys</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Agents use a key to act on your behalf. They show up as
            &ldquo;&lt;name&gt; via &lt;you&gt;&rdquo; everywhere.
          </p>
        </div>
        <Button size="sm" onClick={() => setDialogOpen(true)}>
          <PlusIcon />
          New key
        </Button>
      </div>

      {isAdmin ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Switch
            checked={showAll}
            onCheckedChange={setShowAll}
            aria-label="Show everyone's keys"
          />
          <span>Show everyone&apos;s keys</span>
        </div>
      ) : null}

      {list.isLoading ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-14 w-full rounded-lg" />
          ))}
        </div>
      ) : list.error ? (
        <QueryError error={list.error} what="Agent keys" />
      ) : items.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <RobotIcon />
            </EmptyMedia>
            <EmptyTitle>No agent keys yet</EmptyTitle>
            <EmptyDescription>
              Create a key so an agent like claude can claim tasks and comment.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={() => setDialogOpen(true)}>
              <PlusIcon />
              New key
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <ItemGroup className="gap-2">
          {items.map((key) => {
            const owner = userMap.get(key.ownerUserId)
            const project = key.projectId
              ? (projects.find((entry) => entry.id === key.projectId) ??
                archivedProjects.find((entry) => entry.id === key.projectId))
              : null
            return (
              <AgentKeyRow
                key={key.id}
                agentKey={key}
                ownerName={owner?.displayName ?? key.ownerUserId}
                projectLabel={
                  project
                    ? `${project.key} · ${project.name}${project.archived ? " (archived)" : ""}`
                    : key.projectId
                      ? "Unknown project"
                      : "All projects"
                }
                onRevoke={() =>
                  revoke.mutateAsync(key.id).then(() => undefined)
                }
                revoking={revoke.isPending}
              />
            )
          })}
        </ItemGroup>
      )}

      <Dialog
        open={dialogOpen}
        onOpenChange={(open, details) => {
          // The key is shown once: only the explicit Done button may close it.
          if (created) {
            const eventDetails = details as { cancel?: () => void } | undefined
            eventDetails?.cancel?.()
            return
          }
          handleOpenChange(open)
        }}
      >
        <DialogContent showCloseButton={!created}>
          {created ? (
            <>
              <DialogHeader>
                <DialogTitle>Copy your key</DialogTitle>
                <DialogDescription>
                  Use it as a bearer token when the agent talks to bord.
                </DialogDescription>
              </DialogHeader>
              <Alert>
                <WarningIcon />
                <AlertTitle>Only shown once</AlertTitle>
                <AlertDescription>
                  This is the only time the key is shown. Store it somewhere
                  safe.
                </AlertDescription>
              </Alert>
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  value={created.key}
                  aria-label="Agent key"
                  className="font-mono"
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void copyKey(created.key)}
                >
                  <CopyIcon />
                  Copy
                </Button>
              </div>
              <pre className="overflow-x-auto rounded-md border border-border bg-muted/50 p-2 font-mono text-xs">
                {`Authorization: Bearer ${created.key}`}
              </pre>
              <DialogFooter>
                <Button type="button" onClick={() => handleOpenChange(false)}>
                  Done
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <DialogHeader>
                <DialogTitle>New agent key</DialogTitle>
                <DialogDescription>
                  Name the agent the key acts as. You can revoke it at any time.
                </DialogDescription>
              </DialogHeader>
              <form id="new-agent-key" onSubmit={handleSubmit}>
                <FieldGroup>
                  <Field data-invalid={Boolean(nameError)}>
                    <FieldLabel htmlFor="agent-key-name">Name</FieldLabel>
                    <Input
                      id="agent-key-name"
                      value={name}
                      onChange={(event) => setName(event.target.value)}
                      placeholder="claude"
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={Boolean(nameError)}
                    />
                    <FieldDescription>
                      A letter, then letters, digits or hyphens (max 32).
                    </FieldDescription>
                    {nameError ? <FieldError>{nameError}</FieldError> : null}
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="agent-key-project">Project</FieldLabel>
                    <Select
                      items={projectItems}
                      value={projectId}
                      onValueChange={(value) =>
                        setProjectId(typeof value === "string" ? value : "all")
                      }
                    >
                      <SelectTrigger id="agent-key-project" className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {projectItems.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FieldDescription>
                      Limit the key to one project, or let it act everywhere.
                    </FieldDescription>
                  </Field>
                </FieldGroup>
              </form>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => handleOpenChange(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  form="new-agent-key"
                  disabled={create.isPending}
                >
                  Create key
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}

function AgentKeyRow({
  agentKey,
  ownerName,
  projectLabel,
  onRevoke,
  revoking,
}: {
  agentKey: AgentKey
  ownerName: string
  projectLabel: string
  onRevoke: () => Promise<void>
  revoking: boolean
}) {
  const revokedAt = agentKey.revokedAt
  const [confirmOpen, setConfirmOpen] = React.useState(false)

  return (
    <Item
      variant="outline"
      className={cn("flex-nowrap", revokedAt && "opacity-60")}
    >
      <ItemMedia variant="icon" className="size-8 rounded-md bg-muted">
        <RobotIcon className="size-4 text-muted-foreground" />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="w-full gap-1.5">
          <span
            className={cn("font-mono", revokedAt && "line-through")}
          >
            {agentKey.name}
          </span>
          <span className="truncate font-mono text-[0.6875rem] font-normal text-muted-foreground">
            {agentKey.prefix}…
          </span>
          {revokedAt ? (
            <Badge variant="outline" className="ml-auto shrink-0 font-normal">
              Revoked {timeAgo(revokedAt)}
            </Badge>
          ) : null}
        </ItemTitle>
        <ItemDescription className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span>
            {agentKey.name} via {ownerName}
          </span>
          <span aria-hidden>·</span>
          <span>{projectLabel}</span>
          <span aria-hidden>·</span>
          <span>Created {timeAgo(agentKey.createdAt)}</span>
          <span aria-hidden>·</span>
          <span>
            {agentKey.lastUsedAt
              ? `Last used ${timeAgo(agentKey.lastUsedAt)}`
              : "Never used"}
          </span>
        </ItemDescription>
      </ItemContent>
      {revokedAt ? null : (
        <ItemActions>
          <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
            <AlertDialogTrigger
              render={<Button variant="destructive" size="sm" />}
            >
              Revoke
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Revoke {agentKey.name}?</AlertDialogTitle>
                <AlertDialogDescription>
                  {
                    "Anything using this key stops working immediately. This can't be undone."
                  }
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  onClick={() => {
                    onRevoke()
                      .then(() => setConfirmOpen(false))
                      .catch(() => undefined)
                  }}
                  disabled={revoking}
                >
                  Revoke key
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </ItemActions>
      )}
    </Item>
  )
}
