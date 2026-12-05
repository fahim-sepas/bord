"use client"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { DevLogin } from "@/components/login/dev-login"
import { PasswordLogin } from "@/components/login/password-login"
import { errorMessage } from "@/lib/api"
import { useAuthConfig } from "@/lib/auth"

/** Picks the sign-in the api runs: passwords (better-auth) or the dev user picker (mock). */
export function Login() {
  const config = useAuthConfig()
  if (config.isPending) {
    return (
      <div className="grid min-h-svh place-items-center" aria-busy>
        <Spinner className="size-5 text-muted-foreground" />
      </div>
    )
  }
  if (config.isError) {
    return (
      <div className="grid min-h-svh place-items-center p-6 text-center">
        <div className="max-w-sm space-y-2">
          <p className="text-sm font-medium">Can&apos;t reach the bord API</p>
          <p className="text-xs text-muted-foreground">
            {errorMessage(config.error)}
          </p>
          <Button variant="outline" onClick={() => void config.refetch()}>
            Try again
          </Button>
        </div>
      </div>
    )
  }
  if (config.data.provider === "mock") return <DevLogin />
  return <PasswordLogin signUp={config.data.signUp} />
}
