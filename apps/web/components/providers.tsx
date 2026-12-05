"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import * as React from "react"

import { Toaster } from "@/components/ui/toast"
import { isApiError } from "@/lib/api"

let browserClient: QueryClient | undefined

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 15_000,
        refetchOnWindowFocus: true,
        // 4xx and 501 won't change on retry.
        retry: (count, error) =>
          !(isApiError(error) && error.status < 600 && error.status >= 400 && error.status !== 503) &&
          count < 2,
      },
    },
  })
}

function getClient() {
  if (typeof window === "undefined") return makeClient()
  browserClient ??= makeClient()
  return browserClient
}

function Providers({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={getClient()}>
      <Toaster>{children}</Toaster>
    </QueryClientProvider>
  )
}

export { Providers }
