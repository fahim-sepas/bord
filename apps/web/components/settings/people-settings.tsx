"use client"

import {
  CreateUser,
  type Role,
  type User,
  type UserPassword,
  Username,
} from "@bord/contracts"
import { useQuery } from "@tanstack/react-query"
import {
  ArrowCounterClockwiseIcon,
  CopyIcon,
  CrownIcon,
  DotsThreeIcon,
  LockKeyIcon,
  PasswordIcon,
  PencilSimpleIcon,
  ProhibitIcon,
  UserIcon,
  UserPlusIcon,
  UsersIcon,
  WarningIcon,
} from "@phosphor-icons/react"
import * as React from "react"
import { cn } from "cn"

import { api, errorMessage } from "@/lib/api"
import {
  keys,
  useCreateUser,
  useMe,
  useResetUserPassword,
  useUpdateUser,
  useUsers,
} from "@/lib/queries"
import { UserAvatar } from "@/components/common/actor"
import { QueryError } from "@/components/common/not-available"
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { toast } from "@/components/ui/toast"

const validUsername = (value: string) => Username.safeParse(value).success
/** The server's own email rule (trimmed, lowercased, then z.email()). */
const validEmail = (value: string) =>
  CreateUser.shape.email.safeParse(value).success

/**
 * A dialog's subject that outlives closing: `close()` hides the dialog but
 * keeps the target, so its text doesn't blank out during the close animation.
 */
function useDialogTarget<T>() {
  const [state, setState] = React.useState<{ target: T | null; open: boolean }>(
    {
      target: null,
      open: false,
    }
  )
  return {
    target: state.target,
    open: state.open,
    show: React.useCallback(
      (target: T) => setState({ target, open: true }),
      []
    ),
    close: React.useCallback(
      () => setState((s) => ({ ...s, open: false })),
      []
    ),
  }
}

const roleItems = [
  { value: "member", label: "Member" },
  { value: "admin", label: "Admin" },
]

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    toast.success("Copied")
  } catch {
    toast.error("Couldn't copy to the clipboard")
  }
}

export function PeopleSettings() {
  const { data: me, isLoading, error } = useMe()

  if (error) return <QueryError error={error} what="Your account" />

  if (isLoading) {
    return (
      <div className="flex flex-col gap-4">
        <Skeleton className="h-10 w-64 rounded-md" />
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
            People are managed by admins. Ask an admin on your team to add
            someone or change their role.
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  return <PeopleAdmin />
}

function PeopleAdmin() {
  const { data: me } = useMe()
  const users = useUsers()
  const update = useUpdateUser()
  const resetPassword = useResetUserPassword()

  // Everyone's live keys. Its own key (under the agentKeys prefix, so key
  // changes refresh it) so it never shares a cache entry with the Agent keys screen.
  const agentKeys = useQuery({
    queryKey: [...keys.agentKeysAll, "live-everyone"],
    queryFn: () => api.agentKeys.list({ all: true, revoked: false }),
  })

  const activeKeyCounts = React.useMemo(() => {
    const counts = new Map<string, number>()
    for (const key of agentKeys.data?.items ?? []) {
      if (key.revokedAt) continue
      counts.set(key.ownerUserId, (counts.get(key.ownerUserId) ?? 0) + 1)
    }
    return counts
  }, [agentKeys.data])

  const [addOpen, setAddOpen] = React.useState(false)
  const [editing, setEditing] = React.useState<User | null>(null)
  const roleDialog = useDialogTarget<User>()
  const roleTarget = roleDialog.target
  const deactivateDialog = useDialogTarget<{
    user: User
    deactivated: boolean
  }>()
  const deactivateTarget = deactivateDialog.target
  const resetDialog = useDialogTarget<User>()
  const resetTarget = resetDialog.target
  const [password, setPassword] = React.useState<UserPassword | null>(null)

  const people = React.useMemo(() => {
    const list = [...(users.data ?? [])]
    list.sort(
      (a, b) =>
        Number(Boolean(a.deactivatedAt)) - Number(Boolean(b.deactivatedAt)) ||
        a.displayName.localeCompare(b.displayName)
    )
    return list
  }, [users.data])

  function confirmRoleChange() {
    if (!roleTarget) return
    const nextRole: Role = roleTarget.role === "admin" ? "member" : "admin"
    update.mutate(
      { user: roleTarget.id, patch: { role: nextRole } },
      {
        onSuccess: (person) => {
          roleDialog.close()
          toast.success(
            person.role === "admin"
              ? `${person.displayName} is now an admin`
              : `${person.displayName} is now a member`
          )
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    )
  }

  function confirmDeactivate() {
    if (!deactivateTarget) return
    const { user, deactivated } = deactivateTarget
    update.mutate(
      { user: user.id, patch: { deactivated } },
      {
        onSuccess: (person) => {
          deactivateDialog.close()
          toast.success(
            person.deactivatedAt
              ? `Deactivated ${person.displayName}`
              : `Reactivated ${person.displayName}`
          )
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    )
  }

  function confirmReset() {
    if (!resetTarget) return
    resetPassword.mutate(resetTarget.id, {
      onSuccess: (result) => {
        resetDialog.close()
        setPassword(result)
      },
      onError: (error) => toast.error(errorMessage(error)),
    })
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold">People</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            Everyone with an account. Deactivated people can&apos;t sign in and
            their agent keys stop working; their history is kept.
          </p>
        </div>
        <Button size="sm" onClick={() => setAddOpen(true)}>
          <UserPlusIcon />
          Add person
        </Button>
      </div>

      {users.isLoading ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} className="h-16 w-full rounded-lg" />
          ))}
        </div>
      ) : users.error ? (
        <QueryError error={users.error} what="People" />
      ) : people.length === 0 ? (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <UsersIcon />
            </EmptyMedia>
            <EmptyTitle>No people yet</EmptyTitle>
            <EmptyDescription>
              Add someone so they can sign in and work on issues.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ItemGroup className="gap-2" aria-label="People">
          {people.map((person) => (
            <PersonRow
              key={person.id}
              person={person}
              isSelf={me?.user.id === person.id}
              activeKeyCount={activeKeyCounts.get(person.id) ?? 0}
              keysLoading={agentKeys.isLoading}
              onEdit={() => setEditing(person)}
              onRole={() => roleDialog.show(person)}
              onReset={() => resetDialog.show(person)}
              onDeactivate={(deactivated) =>
                deactivateDialog.show({ user: person, deactivated })
              }
            />
          ))}
        </ItemGroup>
      )}

      <AddPersonDialog open={addOpen} onOpenChange={setAddOpen} />

      {editing ? (
        <EditPersonDialog
          key={editing.id}
          person={editing}
          onOpenChange={(open) => {
            if (!open) setEditing(null)
          }}
        />
      ) : null}

      <AlertDialog
        open={roleDialog.open}
        onOpenChange={(open) => {
          if (!open) roleDialog.close()
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {roleTarget?.role === "admin"
                ? `Remove admin from ${roleTarget.displayName}?`
                : `Make ${roleTarget?.displayName} an admin?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {roleTarget?.role === "admin"
                ? "They lose access to admin settings: projects, people, everyone's agent keys and webhooks. bord won't let the last admin be demoted."
                : "Admins can manage projects, people, everyone's agent keys and webhooks."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmRoleChange}
              disabled={update.isPending}
            >
              {roleTarget?.role === "admin" ? "Make member" : "Make admin"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deactivateDialog.open}
        onOpenChange={(open) => {
          if (!open) deactivateDialog.close()
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {deactivateTarget?.deactivated
                ? `Deactivate ${deactivateTarget.user.displayName}?`
                : `Reactivate ${deactivateTarget?.user.displayName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deactivateTarget?.deactivated
                ? "They can't sign in, their agent keys stop working and their sessions end everywhere. Their issues, comments and history are kept, and you can reactivate them later."
                : "They can sign in again and their agent keys start working again."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant={
                deactivateTarget?.deactivated ? "destructive" : "default"
              }
              onClick={confirmDeactivate}
              disabled={update.isPending}
            >
              {deactivateTarget?.deactivated ? "Deactivate" : "Reactivate"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={resetDialog.open}
        onOpenChange={(open) => {
          if (!open) resetDialog.close()
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Reset {resetTarget?.displayName}&apos;s password?
            </AlertDialogTitle>
            <AlertDialogDescription>
              They&apos;re signed out everywhere, then you&apos;ll get a new
              one-time password to share with them. Their agent keys keep
              working.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmReset}
              disabled={resetPassword.isPending}
            >
              Reset password
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <PasswordDialog
        result={password}
        title="New password"
        onClose={() => setPassword(null)}
      />
    </div>
  )
}

function PersonRow({
  person,
  isSelf,
  activeKeyCount,
  keysLoading,
  onEdit,
  onRole,
  onReset,
  onDeactivate,
}: {
  person: User
  isSelf: boolean
  activeKeyCount: number
  keysLoading: boolean
  onEdit: () => void
  onRole: () => void
  onReset: () => void
  onDeactivate: (deactivated: boolean) => void
}) {
  const deactivated = Boolean(person.deactivatedAt)
  const keyLabel = keysLoading
    ? "…"
    : activeKeyCount === 0
      ? "No agent keys"
      : `${activeKeyCount} agent ${activeKeyCount === 1 ? "key" : "keys"}`

  return (
    <Item
      variant="outline"
      className={cn("flex-nowrap", deactivated && "opacity-60")}
    >
      <ItemMedia>
        <UserAvatar user={person} />
      </ItemMedia>
      <ItemContent className="min-w-0">
        <ItemTitle className="w-full min-w-0">
          <span className="truncate">{person.displayName}</span>
          {isSelf ? (
            <Badge variant="outline" className="shrink-0 font-normal">
              You
            </Badge>
          ) : null}
          <Badge variant="outline" className="shrink-0 font-normal capitalize">
            {person.role}
          </Badge>
          {deactivated ? (
            <Badge variant="outline" className="shrink-0 font-normal">
              Deactivated
            </Badge>
          ) : null}
        </ItemTitle>
        <ItemDescription className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          <span className="font-mono">@{person.username}</span>
          <span className="text-muted-foreground/60" aria-hidden>
            ·
          </span>
          <span className="truncate">{person.email ?? "No email"}</span>
          <span aria-hidden>·</span>
          <span>{keyLabel}</span>
        </ItemDescription>
      </ItemContent>
      <ItemActions>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`${person.displayName} actions`}
              />
            }
          >
            <DotsThreeIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={onEdit}>
              <PencilSimpleIcon />
              Edit name and email
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onRole}>
              {person.role === "admin" ? <UserIcon /> : <CrownIcon />}
              {person.role === "admin" ? "Make member" : "Make admin"}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onReset}>
              <PasswordIcon />
              Reset password
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {deactivated ? (
              <DropdownMenuItem onSelect={() => onDeactivate(false)}>
                <ArrowCounterClockwiseIcon />
                Reactivate
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                variant="destructive"
                disabled={isSelf}
                onSelect={() => onDeactivate(true)}
              >
                <ProhibitIcon />
                Deactivate
                {isSelf ? (
                  <span className="ml-auto text-[0.6875rem] text-muted-foreground">
                    You
                  </span>
                ) : null}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </ItemActions>
    </Item>
  )
}

function AddPersonDialog({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const create = useCreateUser()
  const formId = React.useId()
  const [username, setUsername] = React.useState("")
  const [displayName, setDisplayName] = React.useState("")
  const [email, setEmail] = React.useState("")
  const [role, setRole] = React.useState<Role>("member")
  const [submitted, setSubmitted] = React.useState(false)
  const [created, setCreated] = React.useState<UserPassword | null>(null)

  const [seenOpen, setSeenOpen] = React.useState(open)
  if (open !== seenOpen) {
    setSeenOpen(open)
    if (open) reset()
  }

  const usernameError = !username
    ? submitted
      ? "A username is required."
      : null
    : !validUsername(username)
      ? "Use lowercase letters, digits, _ or -, starting with a letter (max 32)."
      : null
  const nameError =
    submitted && !displayName.trim() ? "A display name is required." : null
  const emailError = !email
    ? submitted
      ? "An email is required."
      : null
    : !validEmail(email)
      ? "Enter a valid email address."
      : null

  function reset() {
    setUsername("")
    setDisplayName("")
    setEmail("")
    setRole("member")
    setSubmitted(false)
    setCreated(null)
  }

  function handleOpenChange(next: boolean) {
    // Closing mid-request would lose the one-time password.
    if (!next && create.isPending) return
    if (!next) reset()
    onOpenChange(next)
  }

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!validUsername(username) || !displayName.trim() || !validEmail(email)) {
      return
    }
    create.mutate(
      {
        username,
        displayName: displayName.trim(),
        email: email.trim(),
        role,
      },
      {
        onSuccess: (result) => {
          setCreated(result)
          toast.success(`Added ${result.user.displayName}`)
        },
        onError: (error) => toast.error(errorMessage(error)),
      }
    )
  }

  if (!open) return null

  if (created) {
    return (
      <PasswordDialog
        result={created}
        title={`Password for ${created.user.displayName}`}
        onClose={() => handleOpenChange(false)}
      />
    )
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add person</DialogTitle>
          <DialogDescription>
            They get a one-time password to sign in with, then can change it
            under Settings → Account.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} onSubmit={handleSubmit}>
          <FieldGroup>
            <Field data-invalid={Boolean(usernameError)}>
              <FieldLabel htmlFor={`${formId}-username`}>Username</FieldLabel>
              <Input
                id={`${formId}-username`}
                value={username}
                onChange={(event) =>
                  setUsername(event.target.value.toLowerCase())
                }
                placeholder="ronin"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                aria-invalid={Boolean(usernameError)}
                aria-describedby={`${formId}-username-hint`}
                autoFocus
              />
              <p
                id={`${formId}-username-hint`}
                className="text-xs/relaxed text-muted-foreground"
              >
                Permanent: board handles and mentions use it. Lowercase letters,
                digits, _ or - (max 32).
              </p>
              {usernameError ? <FieldError>{usernameError}</FieldError> : null}
            </Field>
            <Field data-invalid={Boolean(nameError)}>
              <FieldLabel htmlFor={`${formId}-name`}>Display name</FieldLabel>
              <Input
                id={`${formId}-name`}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                placeholder="Ronin"
                autoComplete="off"
                aria-invalid={Boolean(nameError)}
              />
              {nameError ? <FieldError>{nameError}</FieldError> : null}
            </Field>
            <Field data-invalid={Boolean(emailError)}>
              <FieldLabel htmlFor={`${formId}-email`}>Email</FieldLabel>
              <Input
                id={`${formId}-email`}
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                placeholder="ronin@example.com"
                autoComplete="off"
                aria-invalid={Boolean(emailError)}
              />
              {emailError ? <FieldError>{emailError}</FieldError> : null}
            </Field>
            <Field>
              <FieldLabel htmlFor={`${formId}-role`}>Role</FieldLabel>
              <Select
                items={roleItems}
                value={role}
                onValueChange={(value) =>
                  setRole(value === "admin" ? "admin" : "member")
                }
              >
                <SelectTrigger id={`${formId}-role`} className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {roleItems.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </FieldGroup>
        </form>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={create.isPending}
            onClick={() => handleOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={create.isPending}>
            Add person
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function EditPersonDialog({
  person,
  onOpenChange,
}: {
  person: User
  onOpenChange: (open: boolean) => void
}) {
  const update = useUpdateUser()
  const formId = React.useId()
  const [displayName, setDisplayName] = React.useState(person.displayName)
  const [email, setEmail] = React.useState(person.email ?? "")
  const [submitted, setSubmitted] = React.useState(false)
  const nameError =
    submitted && !displayName.trim() ? "A display name is required." : null
  // An email can be changed but not removed; someone without one may stay so.
  const emailRequired = person.email !== null
  const emailError = !email.trim()
    ? submitted && emailRequired
      ? "An email is required."
      : null
    : !validEmail(email)
      ? "Enter a valid email address."
      : null

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSubmitted(true)
    if (!displayName.trim()) return
    if (email.trim() ? !validEmail(email) : emailRequired) return
    const patch: { displayName?: string; email?: string } = {}
    if (displayName.trim() !== person.displayName)
      patch.displayName = displayName.trim()
    if (email.trim() && email.trim().toLowerCase() !== person.email)
      patch.email = email.trim()
    if (Object.keys(patch).length === 0) {
      onOpenChange(false)
      return
    }
    update.mutate(
      { user: person.id, patch },
      {
        onSuccess: () => {
          toast.success("Person updated")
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
          <DialogTitle>Edit {person.displayName}</DialogTitle>
          <DialogDescription>
            <span className="font-mono">@{person.username}</span> is permanent.
            Change their display name or email here.
          </DialogDescription>
        </DialogHeader>
        <form id={formId} onSubmit={handleSubmit}>
          <FieldGroup>
            <Field data-invalid={Boolean(nameError)}>
              <FieldLabel htmlFor={`${formId}-name`}>Display name</FieldLabel>
              <Input
                id={`${formId}-name`}
                value={displayName}
                onChange={(event) => setDisplayName(event.target.value)}
                autoComplete="off"
                aria-invalid={Boolean(nameError)}
              />
              {nameError ? <FieldError>{nameError}</FieldError> : null}
            </Field>
            <Field data-invalid={Boolean(emailError)}>
              <FieldLabel htmlFor={`${formId}-email`}>Email</FieldLabel>
              <Input
                id={`${formId}-email`}
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="off"
                aria-invalid={Boolean(emailError)}
              />
              {emailError ? <FieldError>{emailError}</FieldError> : null}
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

function PasswordDialog({
  result,
  title,
  onClose,
}: {
  result: UserPassword | null
  title: string
  onClose: () => void
}) {
  if (!result) return null
  // Only "Done" closes it: an outside click or Esc would lose the password for good.
  return (
    <Dialog
      open
      onOpenChange={(_open, details) =>
        (details as { cancel?: () => void } | undefined)?.cancel?.()
      }
    >
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Share this with {result.user.displayName} (
            <span className="font-mono">@{result.user.username}</span>). They
            should change it under Settings → Account.
          </DialogDescription>
        </DialogHeader>
        <Alert>
          <WarningIcon />
          <AlertTitle>Only shown once</AlertTitle>
          <AlertDescription>
            This is the only time the password is shown. Copy it and share it
            privately.
          </AlertDescription>
        </Alert>
        <div className="flex items-center gap-2">
          <Input
            readOnly
            value={result.password}
            aria-label={`New password for ${result.user.username}`}
            className="font-mono"
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void copyText(result.password)}
          >
            <CopyIcon />
            Copy
          </Button>
        </div>
        <DialogFooter>
          <Button type="button" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
