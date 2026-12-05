"use client"

import {
  DesktopIcon,
  DeviceMobileIcon,
  WarningIcon,
} from "@phosphor-icons/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import * as React from "react"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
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
import { Skeleton } from "@/components/ui/skeleton"
import { Spinner } from "@/components/ui/spinner"
import { toast } from "@/components/ui/toast"
import { useAuthConfig } from "@/lib/auth"
import { authClient, authErrorMessage } from "@/lib/auth-client"
import { useMe } from "@/lib/queries"

const MIN_PASSWORD = 8
const sessionsKey = ["auth-sessions"] as const

/** Profile, password and signed-in sessions (better-auth). */
export function AccountSettings() {
  const config = useAuthConfig()
  const { data: me } = useMe()

  return (
    <div className="flex flex-col gap-10">
      <section className="flex flex-col gap-1">
        <h2 className="text-sm font-semibold">Account</h2>
        {me ? (
          <p className="text-xs text-muted-foreground">
            Signed in as{" "}
            <span className="font-medium text-foreground">
              {me.user.displayName}
            </span>{" "}
            (@{me.user.username}
            {me.user.email ? `, ${me.user.email}` : ""}) · {me.user.role}
          </p>
        ) : null}
      </section>

      {config.data?.provider === "mock" ? (
        <Alert className="border-amber-500/40 bg-amber-500/10 text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200">
          <WarningIcon weight="fill" aria-hidden />
          <AlertTitle>Dev mock auth</AlertTitle>
          <AlertDescription className="text-amber-800/80 dark:text-amber-200/70">
            Passwords and sessions exist only with better-auth. Unset BORD_AUTH
            on the api to use them.
          </AlertDescription>
        </Alert>
      ) : config.data ? (
        <>
          <ChangePassword />
          <Sessions />
        </>
      ) : null}
    </div>
  )
}

function ChangePassword() {
  const queryClient = useQueryClient()
  const [current, setCurrent] = React.useState("")
  const [next, setNext] = React.useState("")
  const [confirm, setConfirm] = React.useState("")
  const [revokeOthers, setRevokeOthers] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)

  const tooShort = next.length > 0 && next.length < MIN_PASSWORD
  const mismatch = confirm.length > 0 && confirm !== next

  const change = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.changePassword({
        currentPassword: current,
        newPassword: next,
        revokeOtherSessions: revokeOthers,
      })
      if (error) throw new Error(authErrorMessage(error))
    },
    onSuccess: () => {
      setCurrent("")
      setNext("")
      setConfirm("")
      setError(null)
      toast.success(
        revokeOthers
          ? "Password changed. Other sessions signed out."
          : "Password changed."
      )
      void queryClient.invalidateQueries({ queryKey: sessionsKey })
    },
    onError: (err) => setError(err.message),
  })

  return (
    <section className="flex flex-col gap-4">
      <div>
        <h2 className="text-sm font-semibold">Password</h2>
        <p className="text-xs text-muted-foreground">
          Change the password you sign in with.
        </p>
      </div>
      <form
        className="flex max-w-sm flex-col gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          if (tooShort || mismatch || !current || !next) return
          change.mutate()
        }}
      >
        <FieldGroup className="gap-3">
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor="password-current">Current password</FieldLabel>
            <Input
              id="password-current"
              type="password"
              autoComplete="current-password"
              value={current}
              disabled={change.isPending}
              aria-invalid={Boolean(error) || undefined}
              onChange={(event) => setCurrent(event.target.value)}
            />
            <FieldError>{error}</FieldError>
          </Field>
          <Field data-invalid={tooShort}>
            <FieldLabel htmlFor="password-new">New password</FieldLabel>
            <Input
              id="password-new"
              type="password"
              autoComplete="new-password"
              value={next}
              disabled={change.isPending}
              aria-invalid={tooShort || undefined}
              onChange={(event) => setNext(event.target.value)}
            />
            {tooShort ? (
              <FieldError>Use at least {MIN_PASSWORD} characters.</FieldError>
            ) : (
              <FieldDescription>
                At least {MIN_PASSWORD} characters.
              </FieldDescription>
            )}
          </Field>
          <Field data-invalid={mismatch}>
            <FieldLabel htmlFor="password-confirm">
              Confirm new password
            </FieldLabel>
            <Input
              id="password-confirm"
              type="password"
              autoComplete="new-password"
              value={confirm}
              disabled={change.isPending}
              aria-invalid={mismatch || undefined}
              onChange={(event) => setConfirm(event.target.value)}
            />
            {mismatch ? (
              <FieldError>Passwords don&apos;t match.</FieldError>
            ) : null}
          </Field>
          <Field orientation="horizontal">
            <Checkbox
              id="password-revoke"
              checked={revokeOthers}
              onCheckedChange={(checked) => setRevokeOthers(checked === true)}
              disabled={change.isPending}
            />
            <FieldLabel htmlFor="password-revoke" className="font-normal">
              Sign out my other sessions
            </FieldLabel>
          </Field>
        </FieldGroup>
        <div>
          <Button
            type="submit"
            disabled={
              change.isPending ||
              !current ||
              !next ||
              !confirm ||
              tooShort ||
              mismatch
            }
          >
            {change.isPending ? <Spinner className="size-3.5" /> : null}
            Change password
          </Button>
        </div>
      </form>
    </section>
  )
}

function Sessions() {
  const queryClient = useQueryClient()
  const current = authClient.useSession()
  const sessions = useQuery({
    queryKey: sessionsKey,
    queryFn: async () => {
      const { data, error } = await authClient.listSessions()
      if (error) throw new Error(authErrorMessage(error))
      return [...data].sort(
        (a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt)
      )
    },
  })
  const currentToken = current.data?.session.token

  const revoke = useMutation({
    mutationFn: async (token: string) => {
      const { error } = await authClient.revokeSession({ token })
      if (error) throw new Error(authErrorMessage(error))
    },
    onSuccess: () =>
      void queryClient.invalidateQueries({ queryKey: sessionsKey }),
    onError: (err) => toast.error(err.message),
  })
  const revokeOthers = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.revokeOtherSessions()
      if (error) throw new Error(authErrorMessage(error))
    },
    onSuccess: () => {
      toast.success("Signed out of your other sessions.")
      void queryClient.invalidateQueries({ queryKey: sessionsKey })
    },
    onError: (err) => toast.error(err.message),
  })

  const others = (sessions.data ?? []).filter((s) => s.token !== currentToken)

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold">Sessions</h2>
          <p className="text-xs text-muted-foreground">
            Browsers signed in to your account.
          </p>
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={others.length === 0 || revokeOthers.isPending}
          onClick={() => revokeOthers.mutate()}
        >
          {revokeOthers.isPending ? <Spinner className="size-3.5" /> : null}
          Sign out other sessions
        </Button>
      </div>
      {sessions.isPending ? (
        <div className="flex flex-col gap-2">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : sessions.isError ? (
        <p className="text-xs text-destructive">{sessions.error.message}</p>
      ) : (
        <ItemGroup className="gap-2">
          {sessions.data.map((session) => {
            const isCurrent = session.token === currentToken
            const mobile = /mobile|android|iphone|ipad/i.test(
              session.userAgent ?? ""
            )
            const Icon = mobile ? DeviceMobileIcon : DesktopIcon
            return (
              <Item key={session.id} variant="outline" size="sm">
                <ItemMedia variant="icon">
                  <Icon />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle className="gap-2">
                    {describeAgent(session.userAgent)}
                    {isCurrent ? (
                      <Badge variant="secondary">This browser</Badge>
                    ) : null}
                  </ItemTitle>
                  <ItemDescription>
                    {session.ipAddress ? `${session.ipAddress} · ` : ""}
                    signed in {formatDate(session.createdAt)} · active{" "}
                    {formatDate(session.updatedAt)}
                  </ItemDescription>
                </ItemContent>
                {!isCurrent ? (
                  <ItemActions>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={
                        revoke.isPending && revoke.variables === session.token
                      }
                      onClick={() => revoke.mutate(session.token)}
                    >
                      Sign out
                    </Button>
                  </ItemActions>
                ) : null}
              </Item>
            )
          })}
        </ItemGroup>
      )}
    </section>
  )
}

/** "Firefox on Linux"-style label from a user agent; good enough to tell sessions apart. */
function describeAgent(userAgent: string | null | undefined) {
  if (!userAgent) return "Unknown browser"
  const browser = /edg\//i.test(userAgent)
    ? "Edge"
    : /firefox\//i.test(userAgent)
      ? "Firefox"
      : /chrome\//i.test(userAgent)
        ? "Chrome"
        : /safari\//i.test(userAgent)
          ? "Safari"
          : /curl\//i.test(userAgent)
            ? "curl"
            : "Browser"
  const os = /windows/i.test(userAgent)
    ? "Windows"
    : /android/i.test(userAgent)
      ? "Android"
      : /iphone|ipad|ios/i.test(userAgent)
        ? "iOS"
        : /mac os/i.test(userAgent)
          ? "macOS"
          : /linux/i.test(userAgent)
            ? "Linux"
            : null
  return os ? `${browser} on ${os}` : browser
}

function formatDate(value: string | Date) {
  return new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  })
}
