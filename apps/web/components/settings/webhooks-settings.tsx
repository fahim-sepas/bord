"use client"

import * as React from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  BordEventType,
  type BordEventType as BordEventTypeValue,
  type CreateWebhook,
  type UpdateWebhook,
  type Webhook,
} from "@bord/contracts"
import {
  CopyIcon,
  DotsThreeIcon,
  LockKeyIcon,
  PencilSimpleIcon,
  PlusIcon,
  PlugsConnectedIcon,
  TrashIcon,
  WarningIcon,
} from "@phosphor-icons/react"

import { api, errorMessage } from "@/lib/api"
import { copyText } from "@/lib/clipboard"
import { keys, useArchivedProjects, useMe, useProjects } from "@/lib/queries"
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
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
  FieldDescription,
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

export function WebhooksSettings() {
  const { data: me, isLoading } = useMe()

  if (isLoading) {
    return (
      <div className="flex flex-col gap-4">
        <WebhooksHeader />
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      </div>
    )
  }

  if (me?.user.role !== "admin") {
    return (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LockKeyIcon />
          </EmptyMedia>
          <EmptyTitle>Admins only</EmptyTitle>
          <EmptyDescription>
            Webhooks are managed by admins. Ask an admin on your team to add or
            change one.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return <WebhooksAdmin />
}

function WebhooksHeader({ onAdd }: { onAdd?: () => void }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <h2 className="text-base font-semibold">Webhooks</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          bord POSTs HMAC-SHA256 signed events to these URLs and retries with
          backoff.
        </p>
      </div>
      {onAdd ? (
        <Button size="sm" onClick={onAdd}>
          <PlusIcon />
          Add webhook
        </Button>
      ) : null}
    </div>
  )
}

function WebhooksAdmin() {
  const client = useQueryClient()
  const projects = useProjects().data ?? []
  const archivedProjects = useArchivedProjects().data ?? []

  const [dialog, setDialog] = React.useState<{
    open: boolean
    webhook?: Webhook
  }>({ open: false })
  const [deleting, setDeleting] = React.useState<Webhook | null>(null)

  const list = useQuery({
    queryKey: keys.webhooks,
    queryFn: () => api.webhooks.list(),
  })

  const setActive = useMutation({
    mutationFn: ({ id, active }: { id: string; active: boolean }) =>
      api.webhooks.update(id, { active }),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: keys.webhooks })
      toast.success("Webhook updated")
    },
    onError: (error) => toast.error(errorMessage(error)),
  })

  const remove = useMutation({
    mutationFn: (id: string) => api.webhooks.delete(id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: keys.webhooks })
      setDeleting(null)
      toast.success("Webhook deleted")
    },
    onError: (error) => toast.error(errorMessage(error)),
  })

  const items = list.data?.items ?? []

  return (
    <div className="flex flex-col gap-4">
      <WebhooksHeader onAdd={() => setDialog({ open: true })} />

      {list.isLoading ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      ) : list.error ? (
        <QueryError error={list.error} what="Webhooks" />
      ) : items.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <PlugsConnectedIcon />
            </EmptyMedia>
            <EmptyTitle>No webhooks</EmptyTitle>
            <EmptyDescription>
              Add one to POST signed events to your URL as things change.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" onClick={() => setDialog({ open: true })}>
              <PlusIcon />
              Add webhook
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <ItemGroup className="gap-2">
          {items.map((webhook) => {
            const project = webhook.projectId
              ? (projects.find((entry) => entry.id === webhook.projectId) ??
                archivedProjects.find(
                  (entry) => entry.id === webhook.projectId
                ))
              : null
            return (
              <Item key={webhook.id} variant="outline">
                <ItemMedia variant="icon" className="size-8 rounded-md bg-muted">
                  <PlugsConnectedIcon className="size-4 text-muted-foreground" />
                </ItemMedia>
                <ItemContent className="min-w-0">
                  <ItemTitle className="w-full min-w-0">
                    <span className="truncate font-mono">{webhook.url}</span>
                  </ItemTitle>
                  <ItemDescription className="flex flex-wrap items-center gap-1.5">
                    {webhook.events.length === 0 ? (
                      <Badge variant="outline">All events</Badge>
                    ) : (
                      webhook.events.map((event) => (
                        <Badge
                          key={event}
                          variant="outline"
                          className="font-mono font-normal"
                        >
                          {event}
                        </Badge>
                      ))
                    )}
                    <span className="text-muted-foreground/60" aria-hidden>
                      ·
                    </span>
                    <span>
                      {project
                        ? `${project.key} · ${project.name}${project.archived ? " (archived)" : ""}`
                        : webhook.projectId
                          ? "Unknown project"
                          : "All projects"}
                    </span>
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Switch
                    checked={webhook.active}
                    onCheckedChange={(active) =>
                      setActive.mutate({ id: webhook.id, active })
                    }
                    aria-label={
                      webhook.active ? "Deactivate webhook" : "Activate webhook"
                    }
                  />
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="Webhook actions"
                        />
                      }
                    >
                      <DotsThreeIcon />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem
                        onSelect={() =>
                          setDialog({ open: true, webhook })
                        }
                      >
                        <PencilSimpleIcon />
                        Edit
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        variant="destructive"
                        onSelect={() => setDeleting(webhook)}
                      >
                        <TrashIcon />
                        Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </ItemActions>
              </Item>
            )
          })}
        </ItemGroup>
      )}

      {dialog.open ? (
        <WebhookDialog
          key={dialog.webhook?.id ?? "new"}
          webhook={dialog.webhook}
          onOpenChange={(open) =>
            setDialog((current) => ({ ...current, open }))
          }
        />
      ) : null}

      <AlertDialog
        open={Boolean(deleting)}
        onOpenChange={(open) => {
          if (!open) setDeleting(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete webhook?</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-mono">{deleting?.url}</span> stops receiving
              events immediately. This can&apos;t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => deleting && remove.mutate(deleting.id)}
              disabled={remove.isPending}
            >
              Delete webhook
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function WebhookDialog({
  webhook,
  onOpenChange,
}: {
  webhook?: Webhook
  onOpenChange: (open: boolean) => void
}) {
  const client = useQueryClient()
  const projects = useProjects().data ?? []
  const archivedProjects = useArchivedProjects().data ?? []
  const formId = React.useId()

  const [url, setUrl] = React.useState(webhook?.url ?? "")
  const [events, setEvents] = React.useState<BordEventTypeValue[]>(
    webhook?.events ?? []
  )
  const [projectId, setProjectId] = React.useState(webhook?.projectId ?? "all")
  const [active, setActive] = React.useState(webhook?.active ?? true)
  const [secret, setSecret] = React.useState<string | null>(null)

  const save = useMutation({
    mutationFn: (body: UpdateWebhook) =>
      webhook
        ? api.webhooks.update(webhook.id, body)
        : api.webhooks.create(body as CreateWebhook),
    onSuccess: (result) => {
      void client.invalidateQueries({ queryKey: keys.webhooks })
      const createdSecret = (result as { secret?: string }).secret
      if (createdSecret) {
        setSecret(createdSecret)
      } else {
        toast.success(webhook ? "Webhook updated" : "Webhook added")
        onOpenChange(false)
      }
    },
    onError: (error) => toast.error(errorMessage(error)),
  })

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    save.mutate({
      url: url.trim(),
      events,
      projectId: projectId === "all" ? null : projectId,
      active,
    })
  }

  function toggleEvent(type: BordEventTypeValue) {
    setEvents((current) =>
      current.includes(type)
        ? current.filter((entry) => entry !== type)
        : [...current, type]
    )
  }

  async function copySecret(value: string) {
    const copied = await copyText(value)
    if (copied) toast.success("Copied")
    else toast.error("Couldn't copy to the clipboard")
  }

  const projectItems = [
    { value: "all", label: "All projects" },
    ...[...projects, ...archivedProjects].map((project) => ({
      value: project.id,
      label: `${project.key} · ${project.name}${project.archived ? " (archived)" : ""}`,
    })),
  ]

  return (
    <Dialog
      open
      onOpenChange={(open, details) => {
        // The secret is shown once: only the explicit Done button may close it.
        if (secret) {
          const eventDetails = details as { cancel?: () => void } | undefined
          eventDetails?.cancel?.()
          return
        }
        onOpenChange(open)
      }}
    >
      <DialogContent showCloseButton={!secret}>
        {secret ? (
          <>
            <DialogHeader>
              <DialogTitle>Copy your secret</DialogTitle>
              <DialogDescription>
                Use it to check that a delivery really came from bord.
              </DialogDescription>
            </DialogHeader>
            <Alert>
              <WarningIcon />
              <AlertTitle>Shown only once</AlertTitle>
              <AlertDescription>
                Shown only once. Use it to verify the X-Bord-Signature-256
                header.
              </AlertDescription>
            </Alert>
            <div className="flex items-center gap-2">
              <Input
                readOnly
                value={secret}
                aria-label="Webhook secret"
                className="font-mono"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void copySecret(secret)}
              >
                <CopyIcon />
                Copy
              </Button>
            </div>
            <DialogFooter>
              <Button type="button" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>
                {webhook ? "Edit webhook" : "Add webhook"}
              </DialogTitle>
              <DialogDescription>
                {webhook
                  ? "Change where events go, which events to send, and whether it's active."
                  : "We'll POST a signed JSON body to this URL for each matching event."}
              </DialogDescription>
            </DialogHeader>
            <form id={formId} onSubmit={handleSubmit}>
              <FieldGroup>
                <Field>
                  <FieldLabel htmlFor={`${formId}-url`}>URL</FieldLabel>
                  <Input
                    id={`${formId}-url`}
                    type="url"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://example.com/bord"
                    autoComplete="off"
                    spellCheck={false}
                    required
                  />
                </Field>
                <Field>
                  <FieldLabel>Events</FieldLabel>
                  <div className="grid max-h-40 gap-2 overflow-y-auto rounded-md border border-border p-2 sm:grid-cols-2">
                    {BordEventType.options.map((type) => (
                      <label
                        key={type}
                        className="flex cursor-pointer items-center gap-2 text-xs"
                      >
                        <Checkbox
                          checked={events.includes(type)}
                          onCheckedChange={() => toggleEvent(type)}
                        />
                        <span className="font-mono">{type}</span>
                      </label>
                    ))}
                  </div>
                  <FieldDescription>
                    Leave all unchecked to receive every event.
                  </FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${formId}-project`}>Project</FieldLabel>
                  <Select
                    items={projectItems}
                    value={projectId}
                    onValueChange={(value) =>
                      setProjectId(typeof value === "string" ? value : "all")
                    }
                  >
                    <SelectTrigger id={`${formId}-project`} className="w-full">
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
                </Field>
                <Field orientation="horizontal">
                  <FieldLabel>Active</FieldLabel>
                  <Switch
                    checked={active}
                    onCheckedChange={setActive}
                    aria-label="Webhook active"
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
              <Button type="submit" form={formId} disabled={save.isPending}>
                {webhook ? "Save changes" : "Add webhook"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
