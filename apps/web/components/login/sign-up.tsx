"use client"

import { useQueryClient } from "@tanstack/react-query"
import Link from "next/link"
import { useRouter, useSearchParams } from "next/navigation"
import * as React from "react"

import { AuthCard } from "@/components/login/auth-card"
import { Button } from "@/components/ui/button"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { safeNext, useAuthConfig } from "@/lib/auth"
import { authClient, authErrorMessage } from "@/lib/auth-client"

/** bord's username rule (`Username` in @bord/contracts), before lowercasing. */
const USERNAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/
const MIN_PASSWORD = 8

export function SignUp() {
  const config = useAuthConfig()
  const router = useRouter()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  const next = safeNext(searchParams.get("next"))
  const [form, setForm] = React.useState({
    name: "",
    username: "",
    email: "",
    password: "",
  })
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [touched, setTouched] = React.useState(false)

  const usernameError =
    touched && !USERNAME.test(form.username.trim())
      ? "Start with a letter, then letters, digits, _ or - (up to 32)."
      : null
  const passwordError =
    touched && form.password.length < MIN_PASSWORD
      ? `Use at least ${MIN_PASSWORD} characters.`
      : null

  const set =
    (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement>) =>
      setForm((f) => ({ ...f, [key]: event.target.value }))

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setTouched(true)
    if (pending) return
    if (
      !USERNAME.test(form.username.trim()) ||
      form.password.length < MIN_PASSWORD
    )
      return
    setPending(true)
    setError(null)
    const { error } = await authClient.signUp.email({
      name: form.name.trim(),
      username: form.username.trim(),
      email: form.email.trim(),
      password: form.password,
    })
    if (error) {
      setError(authErrorMessage(error))
      setPending(false)
      return
    }
    queryClient.clear()
    router.replace(next)
  }

  if (config.isPending) return null
  if (config.data?.provider === "mock" || config.data?.signUp === false) {
    return (
      <AuthCard
        title="Sign-up is closed"
        description="Accounts on this server are created by an admin."
      >
        <Button variant="outline" render={<Link href="/login" />}>
          Back to sign in
        </Button>
      </AuthCard>
    )
  }

  return (
    <AuthCard
      title="Create your account"
      description="You'll use your username to sign in."
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => void onSubmit(event)}
        noValidate
      >
        <FieldGroup className="gap-3">
          <Field>
            <FieldLabel htmlFor="signup-name">Full name</FieldLabel>
            <Input
              id="signup-name"
              autoComplete="name"
              autoFocus
              required
              value={form.name}
              disabled={pending}
              onChange={set("name")}
            />
          </Field>
          <Field data-invalid={Boolean(usernameError)}>
            <FieldLabel htmlFor="signup-username">Username</FieldLabel>
            <Input
              id="signup-username"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              value={form.username}
              disabled={pending}
              aria-invalid={Boolean(usernameError) || undefined}
              onChange={set("username")}
            />
            {usernameError ? (
              <FieldError>{usernameError}</FieldError>
            ) : (
              <FieldDescription>
                How people @mention you. Stored in lowercase.
              </FieldDescription>
            )}
          </Field>
          <Field>
            <FieldLabel htmlFor="signup-email">Email</FieldLabel>
            <Input
              id="signup-email"
              type="email"
              autoComplete="email"
              required
              value={form.email}
              disabled={pending}
              onChange={set("email")}
            />
          </Field>
          <Field data-invalid={Boolean(passwordError)}>
            <FieldLabel htmlFor="signup-password">Password</FieldLabel>
            <Input
              id="signup-password"
              type="password"
              autoComplete="new-password"
              required
              value={form.password}
              disabled={pending}
              aria-invalid={Boolean(passwordError) || undefined}
              onChange={set("password")}
            />
            {passwordError ? (
              <FieldError>{passwordError}</FieldError>
            ) : (
              <FieldDescription>
                At least {MIN_PASSWORD} characters.
              </FieldDescription>
            )}
          </Field>
        </FieldGroup>
        <FieldError>{error}</FieldError>
        <Button
          type="submit"
          disabled={
            pending ||
            !form.name.trim() ||
            !form.username.trim() ||
            !form.email.trim() ||
            !form.password
          }
        >
          {pending ? <Spinner className="size-3.5" /> : null}
          Create account
        </Button>
      </form>
      <p className="text-center text-xs text-muted-foreground">
        Already have an account?{" "}
        <Link
          href={
            next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`
          }
          className="font-medium text-foreground underline-offset-4 hover:underline"
        >
          Sign in
        </Link>
      </p>
    </AuthCard>
  )
}
