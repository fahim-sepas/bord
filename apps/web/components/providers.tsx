"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { Preferences } from "@ui-sdk/react/preferences"
import * as React from "react"

import { AgentBridge } from "@/components/shell/agent-bridge"
import { Toaster } from "@/components/ui/toast"
import { isApiError } from "@/lib/api"
import { densityPreference } from "@/lib/preferences"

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
    <Preferences preferences={[densityPreference]}>
      <QueryClientProvider client={getClient()}>
        <Toaster>
          {children}
          <AgentBridge />
        </Toaster>
      </QueryClientProvider>
    </Preferences>
  )
}

export { Providers }
