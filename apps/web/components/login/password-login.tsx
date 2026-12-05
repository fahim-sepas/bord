"use client"

import { useQueryClient } from "@tanstack/react-query"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import * as React from "react"

import { AuthCard } from "@/components/login/auth-card"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { safeNext } from "@/lib/auth"
import { authClient, authErrorMessage } from "@/lib/auth-client"

/** Username + password sign-in (better-auth). */
export function PasswordLogin({ signUp }: { signUp: boolean }) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  const next = safeNext(searchParams.get("next"))
  const [username, setUsername] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError(null)
    const { error } = await authClient.signIn.username({
      username: username.trim(),
      password,
    })
    if (error) {
      setError(authErrorMessage(error))
      setPending(false)
      return
    }
    queryClient.clear()
    router.replace(next)
  }

  return (
    <AuthCard
      title="Sign in"
      description="Use your bord username and password."
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => void onSubmit(event)}
        noValidate
      >
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor="login-username">Username</FieldLabel>
            <Input
              id="login-username"
              name="username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              required
              value={username}
              disabled={pending}
              onChange={(event) => setUsername(event.target.value)}
            />
          </Field>
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor="login-password">Password</FieldLabel>
            <Input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              disabled={pending}
              aria-invalid={Boolean(error) || undefined}
              onChange={(event) => setPassword(event.target.value)}
            />
            <FieldError>{error}</FieldError>
          </Field>
        </FieldGroup>
        <Button
          type="submit"
          disabled={pending || !username.trim() || !password}
        >
          {pending ? <Spinner className="size-3.5" /> : null}
          Sign in
        </Button>
      </form>
      {signUp ? (
        <p className="text-center text-xs text-muted-foreground">
          New here?{" "}
          <Link
            href={
              next === "/"
                ? "/signup"
                : `/signup?next=${encodeURIComponent(next)}`
            }
            className="font-medium text-foreground underline-offset-4 hover:underline"
          >
            Create an account
          </Link>
        </p>
      ) : (
        <p className="text-center text-xs text-muted-foreground">
          No account? Ask an admin to create one.
        </p>
      )}
    </AuthCard>
  )
}
