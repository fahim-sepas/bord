"use client"

import { createAgent, registerTools } from "@ui-sdk/react/agent"
import * as React from "react"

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

type PendingConfirm = {
  message: string
  resolve: (approved: boolean) => void
}

/**
 * Exposes bord's ui-sdk controls to WebMCP browser agents via `createAgent` +
 * `registerTools`, gating any `data-agent-confirm` action behind a human prompt.
 */
export function AgentBridge() {
  const [pending, setPending] = React.useState<PendingConfirm | null>(null)
  const pendingRef = React.useRef<PendingConfirm | null>(null)

  React.useEffect(() => {
    const askHuman = (message: string, signal?: AbortSignal) =>
      new Promise<boolean>((resolve) => {
        if (signal?.aborted) {
          resolve(false)
          return
        }
        const entry: PendingConfirm = { message, resolve }
        pendingRef.current = entry
        setPending(entry)
        signal?.addEventListener(
          "abort",
          () => {
            if (pendingRef.current === entry) {
              pendingRef.current = null
              setPending(null)
              resolve(false)
            }
          },
          { once: true }
        )
      })

    const agent = createAgent({
      allow: (step, { signal }) => (step.confirm ? askHuman(step.confirm, signal) : true),
    })

    const unregister = registerTools(agent, { allow: () => true })
    return () => {
      unregister()
      if (pendingRef.current) {
        pendingRef.current.resolve(false)
        pendingRef.current = null
      }
    }
  }, [])

  const finish = (approved: boolean) => {
    const current = pendingRef.current
    pendingRef.current = null
    setPending(null)
    current?.resolve(approved)
  }

  return (
    <AlertDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open && pendingRef.current) finish(false)
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Allow browser agent action?</AlertDialogTitle>
          <AlertDialogDescription>
            {pending?.message ?? "An agent requested a protected action in bord."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => finish(false)}>Deny</AlertDialogCancel>
          <AlertDialogAction onClick={() => finish(true)}>Allow once</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
