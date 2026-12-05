"use client"

import type { Role } from "@bord/contracts"
import { WarningIcon } from "@phosphor-icons/react"
import { useShortcut } from "@ui-sdk/react/shortcuts"
import { useQueryClient } from "@tanstack/react-query"
import { useRouter, useSearchParams } from "next/navigation"
import * as React from "react"

import { UserAvatar } from "@/components/common/actor"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Item, ItemActions, ItemContent, ItemMedia, ItemTitle } from "@/components/ui/item"
import { Kbd } from "@/components/ui/kbd"
import { Separator } from "@/components/ui/separator"
import { Spinner } from "@/components/ui/spinner"
import { toast } from "@/components/ui/toast"
import { api, errorMessage } from "@/lib/api"

const SEEDED_USERS = [
  { username: "ronin", displayName: "Ronin", role: "admin", shortcut: "1" },
  { username: "alice", displayName: "Alice", role: "member", shortcut: "2" },
  { username: "bob", displayName: "Bob", role: "member", shortcut: "3" },
] as const satisfies readonly {
  username: string
  displayName: string
  role: Role
  shortcut: string
}[]

function safeNext(raw: string | null) {
  return raw?.startsWith("/") && !raw.startsWith("//") ? raw : "/"
}

function DevLogin() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  const [pending, setPending] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [username, setUsername] = React.useState("")

  const busy = pending !== null
  const next = safeNext(searchParams.get("next"))

  async function signIn(user: string) {
    if (pending !== null) return
    setPending(user)
    setError(null)
    try {
      await api.dev.login({ user })
      queryClient.clear()
      router.replace(next)
    } catch (err) {
      const message = errorMessage(err)
      setError(message)
      toast.error(message)
      setPending(null)
    }
  }

  useShortcut("1", () => void signIn(SEEDED_USERS[0].username), {
    description: "Sign in as Ronin",
    when: () => !busy,
  })
  useShortcut("2", () => void signIn(SEEDED_USERS[1].username), {
    description: "Sign in as Alice",
    when: () => !busy,
  })
  useShortcut("3", () => void signIn(SEEDED_USERS[2].username), {
    description: "Sign in as Bob",
    when: () => !busy,
  })

  return (
    <div className="grid min-h-svh place-items-center bg-muted/30 p-4 sm:p-6">
      <div className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-sm">
        <div className="flex flex-col gap-5">
          <header>
            <div className="flex items-center gap-2">
              <span
                aria-hidden
                className="grid size-7 place-items-center rounded-md bg-foreground text-sm font-semibold text-background"
              >
                b
              </span>
              <span className="text-sm font-semibold tracking-tight">bord</span>
            </div>
            <h1 className="mt-5 text-base font-semibold">Sign in</h1>
            <p className="mt-1 text-xs text-muted-foreground">Pick a seeded user to continue.</p>
          </header>

          <Alert className="border-amber-500/40 bg-amber-500/10 text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-200">
            <WarningIcon weight="fill" aria-hidden />
            <AlertTitle>Dev mock auth</AlertTitle>
            <AlertDescription className="text-amber-800/80 dark:text-amber-200/70">
              No passwords. This picks a seeded user and sets a cookie. Real sign-in uses LDAP via
              Dex.
            </AlertDescription>
          </Alert>

          <div className="flex flex-col gap-2">
            {SEEDED_USERS.map((user) => {
              return (
                <Item
                  key={user.username}
                  variant="outline"
                  size="sm"
                  render={<button type="button" />}
                  className="cursor-pointer bg-card text-left hover:border-ring/50 hover:bg-muted/50 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                  aria-label={`Sign in as ${user.displayName} (${user.role})`}
                  aria-keyshortcuts={user.shortcut}
                  aria-disabled={busy || undefined}
                  aria-busy={pending === user.username || undefined}
                  onClick={() => void signIn(user.username)}
                >
                  <ItemMedia>
                    <UserAvatar
                      user={{ username: user.username, displayName: user.displayName }}
                    />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle className="gap-1.5">
                      {user.displayName}
                      <span className="font-normal text-muted-foreground">@{user.username}</span>
                    </ItemTitle>
                  </ItemContent>
                  <ItemActions>
                    <Badge variant={user.role === "admin" ? "default" : "secondary"}>
                      {user.role}
                    </Badge>
                    {pending === user.username ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Kbd aria-hidden>{user.shortcut}</Kbd>
                    )}
                  </ItemActions>
                </Item>
              )
            })}
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </div>

          <Separator />

          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              const trimmed = username.trim()
              if (trimmed) void signIn(trimmed)
            }}
          >
            <p className="text-xs font-medium">Or another username</p>
            <div className="flex gap-2">
              <Input
                aria-label="Username"
                placeholder="username"
                autoComplete="username"
                spellCheck={false}
                value={username}
                disabled={busy}
                onChange={(event) => setUsername(event.target.value)}
              />
              <Button type="submit" disabled={busy || username.trim() === ""}>
                {pending !== null && !SEEDED_USERS.some((user) => user.username === pending) ? (
                  <Spinner className="size-3.5" />
                ) : null}
                Sign in
              </Button>
            </div>
          </form>

          <p className="text-[0.6875rem] leading-relaxed text-muted-foreground">
            The API answers to{" "}
            <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.625rem] text-foreground/80">
              x-bord-user
            </code>{" "}
            and agent keys too — see the README.
          </p>
        </div>
      </div>
    </div>
  )
}

export { DevLogin }
