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

/**
 * A post-login destination, only ever a path on this origin. Browsers read
 * `/\evil.com` or `/<tab>/evil.com` as another host, so parse it the way they do.
 */
export function safeNext(raw: string | null | undefined) {
  if (!raw || !raw.startsWith("/") || /[\\\u0000-\u001f]/.test(raw)) return "/"
  try {
    const base = "http://bord.invalid"
    const url = new URL(raw, base)
    // Dot segments can normalize to `//host` (`/.//evil.com`): refuse those too.
    if (url.origin !== base || url.pathname.startsWith("//")) return "/"
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return "/"
  }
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
