"use client"

import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useRouter } from "next/navigation"

import { api } from "@/lib/api"
import { authClient } from "@/lib/auth-client"
import { keys } from "@/lib/queries"

/** Which sign-in the api runs (better-auth or mock) and whether sign-up is open. */
export function useAuthConfig() {
  return useQuery({
    queryKey: keys.authConfig,
    queryFn: ({ signal }) => api.auth.config({ signal }),
    staleTime: Infinity,
  })
}

/** Only allow same-site paths as a post-login destination. */
export function safeNext(raw: string | null | undefined) {
  return raw?.startsWith("/") && !raw.startsWith("//") ? raw : "/"
}

/** Ends the session (whichever provider), drops cached data, goes to /login. */
export function useSignOut() {
  const router = useRouter()
  const client = useQueryClient()
  const { data: config } = useAuthConfig()
  return async () => {
    if (config?.provider === "mock") await api.dev.logout().catch(() => {})
    else await authClient.signOut().catch(() => {})
    client.clear()
    router.replace("/login")
  }
}
